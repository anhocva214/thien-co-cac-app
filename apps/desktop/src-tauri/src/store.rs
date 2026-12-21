//! Local note storage: an append-only log of encrypted Yjs updates per document, plus one
//! encrypted snapshot per document that replaces the log entries it covers.
//!
//! This module only ever sees ciphertext. Encryption happens in the WebView with the local
//! key, so a copy of the database file reveals document ids, sizes and timing, not content.
//!
//! Durability: WAL with `synchronous = FULL`, every write in its own transaction. Ids come
//! from `AUTOINCREMENT`, so they are never reused after a compaction deletes rows.

use std::fmt;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

pub const SCHEMA_VERSION: i64 = 1;
pub const MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;
const MAX_DOC_ID_LEN: usize = 64;
const META_KEY_CREATED: &str = "key_created";
const META_KEY_CHECK: &str = "key_check";

#[derive(Debug)]
pub enum StoreError {
    InvalidDocId,
    EmptyBlob,
    BlobTooLarge,
    /// The snapshot does not cover anything the current one does not already cover.
    StaleCompaction,
    /// `upto_id` is not an update of this document.
    UnknownUpdate,
    KeyCheckExists,
    /// The file was written by a newer version of the app; it is left untouched.
    NewerSchema,
    #[allow(dead_code)] // detail kept for Debug output
    Sqlite(rusqlite::Error),
}

impl StoreError {
    /// Stable code for the WebView. Never contains document data.
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::InvalidDocId => "invalid_doc_id",
            StoreError::EmptyBlob => "empty_blob",
            StoreError::BlobTooLarge => "blob_too_large",
            StoreError::StaleCompaction => "stale_compaction",
            StoreError::UnknownUpdate => "unknown_update",
            StoreError::KeyCheckExists => "key_check_exists",
            StoreError::NewerSchema => "newer_schema",
            StoreError::Sqlite(_) => "storage_error",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sqlite(e)
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpdate {
    pub id: i64,
    pub blob: Vec<u8>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct LoadedDoc {
    pub snapshot: Option<Vec<u8>>,
    /// Updates after the snapshot, in write order.
    pub updates: Vec<StoredUpdate>,
}

pub struct Store {
    conn: Connection,
}

pub fn valid_doc_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_DOC_ID_LEN
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

fn is_busy(e: &rusqlite::Error) -> bool {
    matches!(e.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked))
}

/// Switching a new file to WAL needs it to itself, and SQLite reports "busy" at once instead
/// of waiting, so wait here: another process may be opening the same file right now.
fn set_wal(conn: &Connection) -> Result<()> {
    let deadline = std::time::Instant::now() + BUSY_TIMEOUT;
    loop {
        match conn.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0)) {
            Ok(mode) if mode.eq_ignore_ascii_case("wal") => return Ok(()),
            // The file stayed in its old mode because another connection held it.
            Ok(_) => {}
            Err(e) if is_busy(&e) => {}
            Err(e) => return Err(e.into()),
        }
        if std::time::Instant::now() >= deadline {
            return Err(StoreError::Sqlite(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                Some("could not switch to WAL".into()),
            )));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

fn check_doc_id(id: &str) -> Result<()> {
    if valid_doc_id(id) { Ok(()) } else { Err(StoreError::InvalidDocId) }
}

fn check_blob(blob: &[u8]) -> Result<()> {
    if blob.is_empty() {
        Err(StoreError::EmptyBlob)
    } else if blob.len() > MAX_BLOB_BYTES {
        Err(StoreError::BlobTooLarge)
    } else {
        Ok(())
    }
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        set_wal(&conn)?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        let mut store = Store { conn };
        store.migrate()?;
        Ok(store)
    }

    /// Under the write lock, so a second process opening the same new file waits and then
    /// sees the tables the first one made instead of creating them again.
    fn migrate(&mut self) -> Result<()> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(StoreError::NewerSchema);
        }
        if version < 1 {
            tx.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
                 CREATE TABLE updates (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   doc_id TEXT NOT NULL,
                   blob BLOB NOT NULL
                 );
                 CREATE INDEX updates_doc_idx ON updates (doc_id, id);
                 CREATE TABLE snapshots (
                   doc_id TEXT PRIMARY KEY,
                   blob BLOB NOT NULL,
                   upto_id INTEGER NOT NULL
                 ) WITHOUT ROWID;
                 PRAGMA user_version = 1;",
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn append(&mut self, doc_id: &str, blob: &[u8]) -> Result<i64> {
        check_doc_id(doc_id)?;
        check_blob(blob)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO updates (doc_id, blob) VALUES (?1, ?2)", params![doc_id, blob])?;
        let id = tx.last_insert_rowid();
        tx.commit()?;
        Ok(id)
    }

    pub fn load(&mut self, doc_id: &str) -> Result<LoadedDoc> {
        check_doc_id(doc_id)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let snapshot: Option<Vec<u8>> = tx
            .query_row("SELECT blob FROM snapshots WHERE doc_id = ?1", [doc_id], |r| r.get(0))
            .optional()?;
        let updates = {
            let mut stmt = tx.prepare("SELECT id, blob FROM updates WHERE doc_id = ?1 ORDER BY id")?;
            let rows = stmt.query_map([doc_id], |r| Ok(StoredUpdate { id: r.get(0)?, blob: r.get(1)? }))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.commit()?;
        Ok(LoadedDoc { snapshot, updates })
    }

    /// Replaces the snapshot and drops every update with `id <= upto_id`, atomically.
    /// The caller built `blob` from the old snapshot plus exactly those updates.
    pub fn compact(&mut self, doc_id: &str, blob: &[u8], upto_id: i64) -> Result<()> {
        check_doc_id(doc_id)?;
        check_blob(blob)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: Option<i64> = tx
            .query_row("SELECT upto_id FROM snapshots WHERE doc_id = ?1", [doc_id], |r| r.get(0))
            .optional()?;
        if current.is_some_and(|c| upto_id <= c) {
            return Err(StoreError::StaleCompaction);
        }
        let known = tx
            .query_row("SELECT 1 FROM updates WHERE doc_id = ?1 AND id = ?2", params![doc_id, upto_id], |_| Ok(()))
            .optional()?;
        if known.is_none() {
            return Err(StoreError::UnknownUpdate);
        }
        tx.execute(
            "INSERT INTO snapshots (doc_id, blob, upto_id) VALUES (?1, ?2, ?3)
             ON CONFLICT (doc_id) DO UPDATE SET blob = excluded.blob, upto_id = excluded.upto_id",
            params![doc_id, blob, upto_id],
        )?;
        tx.execute("DELETE FROM updates WHERE doc_id = ?1 AND id <= ?2", params![doc_id, upto_id])?;
        tx.commit()?;
        Ok(())
    }

    /// Deletes every update and the snapshot of `doc_id`, atomically: the note is gone for
    /// good (a note in the trash for 30 days). Freed pages may keep the old ciphertext until
    /// SQLite reuses them; it stays unreadable without the key.
    pub fn purge(&mut self, doc_id: &str) -> Result<()> {
        check_doc_id(doc_id)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM updates WHERE doc_id = ?1", [doc_id])?;
        tx.execute("DELETE FROM snapshots WHERE doc_id = ?1", [doc_id])?;
        tx.commit()?;
        Ok(())
    }

    /// The encrypted known value the WebView uses to tell a wrong local key from a right one.
    pub fn key_check(&self) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [META_KEY_CHECK], |r| r.get(0))
            .optional()?)
    }

    /// Written once; a second write would let a wrong key bless itself.
    pub fn set_key_check(&mut self, blob: &[u8]) -> Result<()> {
        check_blob(blob)?;
        let n = self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO NOTHING",
            params![META_KEY_CHECK, blob],
        )?;
        if n == 0 { Err(StoreError::KeyCheckExists) } else { Ok(()) }
    }

    /// Takes the database write lock until the returned guard is committed or dropped. Another
    /// process calling this waits (up to the busy timeout), so only one of them can decide the
    /// file is new and create the local key.
    pub fn begin_key_setup(&mut self) -> Result<KeySetup<'_>> {
        Ok(KeySetup { tx: self.conn.transaction_with_behavior(TransactionBehavior::Immediate)? })
    }

    #[cfg(test)]
    pub fn needs_existing_key(&self) -> Result<bool> {
        needs_existing_key(&self.conn)
    }

    #[cfg(test)]
    pub fn mark_key_created(&mut self) -> Result<()> {
        mark_key_created(&self.conn)
    }
}

/// The write lock held while the local key is looked up or created. Dropping it without
/// `commit` rolls back the mark.
pub struct KeySetup<'a> {
    tx: rusqlite::Transaction<'a>,
}

impl KeySetup<'_> {
    pub fn needs_existing_key(&self) -> Result<bool> {
        needs_existing_key(&self.tx)
    }

    pub fn mark_key_created(&self) -> Result<()> {
        mark_key_created(&self.tx)
    }

    pub fn commit(self) -> Result<()> {
        Ok(self.tx.commit()?)
    }
}

/// True once a local key was ever handed out for this file, or the file holds any data.
/// A missing key is then an error, never a reason to make a new one.
fn needs_existing_key(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM meta) OR EXISTS (SELECT 1 FROM updates) OR EXISTS (SELECT 1 FROM snapshots)",
        [],
        |r| r.get(0),
    )?)
}

fn mark_key_created(conn: &Connection) -> Result<()> {
    conn.execute("INSERT INTO meta (key, value) VALUES (?1, x'01') ON CONFLICT (key) DO NOTHING", [META_KEY_CREATED])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> TempDir {
            let mut bytes = [0u8; 8];
            getrandom::fill(&mut bytes).unwrap();
            let suffix: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
            let dir = std::env::temp_dir().join(format!("ghichu-store-{name}-{suffix}"));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn db(&self) -> PathBuf {
            self.0.join("ghichu.db")
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn appends_and_loads_in_order_per_document() {
        let dir = TempDir::new("order");
        let mut s = Store::open(&dir.db()).unwrap();
        let a1 = s.append("a", b"a1").unwrap();
        let b1 = s.append("b", b"b1").unwrap();
        let a2 = s.append("a", b"a2").unwrap();
        assert!(a1 < b1 && b1 < a2);
        let a = s.load("a").unwrap();
        assert_eq!(a.snapshot, None);
        assert_eq!(a.updates, vec![StoredUpdate { id: a1, blob: b"a1".to_vec() }, StoredUpdate { id: a2, blob: b"a2".to_vec() }]);
        assert_eq!(s.load("b").unwrap().updates.len(), 1);
        assert_eq!(s.load("missing").unwrap(), LoadedDoc::default());
    }

    #[test]
    fn purge_deletes_one_document_and_nothing_else() {
        let dir = TempDir::new("purge");
        let mut s = Store::open(&dir.db()).unwrap();
        s.append("a", b"a1").unwrap();
        let a2 = s.append("a", b"a2").unwrap();
        s.append("a", b"a3").unwrap();
        s.compact("a", b"snap", a2).unwrap();
        let b1 = s.append("b", b"b1").unwrap();
        s.set_key_check(b"check").unwrap();
        s.purge("a").unwrap();
        assert_eq!(s.load("a").unwrap(), LoadedDoc::default());
        assert_eq!(s.load("b").unwrap().updates, vec![StoredUpdate { id: b1, blob: b"b1".to_vec() }]);
        assert_eq!(s.key_check().unwrap().as_deref(), Some(&b"check"[..]));
        s.purge("a").unwrap(); // already gone: fine
        s.purge("missing").unwrap();
        assert!(matches!(s.purge("../a"), Err(StoreError::InvalidDocId)));
        // A note written again after its purge starts afresh.
        let again = s.append("a", b"new").unwrap();
        assert!(again > b1);
        assert_eq!(s.load("a").unwrap().updates.len(), 1);
        drop(s);
        let mut s = Store::open(&dir.db()).unwrap();
        assert_eq!(s.load("a").unwrap().updates[0].blob, b"new");
        assert!(s.load("a").unwrap().snapshot.is_none());
    }

    #[test]
    fn keeps_data_across_reopen() {
        let dir = TempDir::new("reopen");
        {
            let mut s = Store::open(&dir.db()).unwrap();
            s.append("a", b"one").unwrap();
        }
        let mut s = Store::open(&dir.db()).unwrap();
        assert_eq!(s.load("a").unwrap().updates[0].blob, b"one");
    }

    #[test]
    fn compaction_replaces_covered_updates_and_keeps_later_ones() {
        let dir = TempDir::new("compact");
        let mut s = Store::open(&dir.db()).unwrap();
        let u1 = s.append("a", b"u1").unwrap();
        let u2 = s.append("a", b"u2").unwrap();
        let other = s.append("b", b"b1").unwrap();
        let u3 = s.append("a", b"u3").unwrap();
        s.compact("a", b"snap-1-2", u2).unwrap();
        let a = s.load("a").unwrap();
        assert_eq!(a.snapshot.as_deref(), Some(&b"snap-1-2"[..]));
        assert_eq!(a.updates, vec![StoredUpdate { id: u3, blob: b"u3".to_vec() }]);
        assert_eq!(s.load("b").unwrap().updates[0].id, other, "other documents are untouched");

        // Older or equal coverage, ids of other documents and unknown ids are refused
        // without changing anything.
        assert!(matches!(s.compact("a", b"old", u1), Err(StoreError::StaleCompaction)));
        assert!(matches!(s.compact("a", b"same", u2), Err(StoreError::StaleCompaction)));
        assert!(matches!(s.compact("a", b"foreign", other), Err(StoreError::UnknownUpdate)));
        assert!(matches!(s.compact("a", b"ghost", u3 + 100), Err(StoreError::UnknownUpdate)));
        assert_eq!(s.load("a").unwrap(), LoadedDoc {
            snapshot: Some(b"snap-1-2".to_vec()),
            updates: vec![StoredUpdate { id: u3, blob: b"u3".to_vec() }],
        });

        s.compact("a", b"snap-all", u3).unwrap();
        assert_eq!(s.load("a").unwrap(), LoadedDoc { snapshot: Some(b"snap-all".to_vec()), updates: vec![] });
        // Ids are not reused after the rows are gone, so a new update sorts after the snapshot.
        assert!(s.append("a", b"u4").unwrap() > u3);
    }

    #[test]
    fn refuses_bad_ids_and_blobs() {
        let dir = TempDir::new("validate");
        let mut s = Store::open(&dir.db()).unwrap();
        for bad in ["", "a/b", "../x", "a b", "é", &"x".repeat(65)] {
            assert!(matches!(s.append(bad, b"x"), Err(StoreError::InvalidDocId)), "{bad:?}");
            assert!(matches!(s.load(bad), Err(StoreError::InvalidDocId)), "{bad:?}");
        }
        assert!(s.append(&"x".repeat(64), b"x").is_ok());
        assert!(matches!(s.append("a", b""), Err(StoreError::EmptyBlob)));
        assert!(matches!(s.append("a", &vec![0u8; MAX_BLOB_BYTES + 1]), Err(StoreError::BlobTooLarge)));
    }

    #[test]
    fn key_check_is_written_once() {
        let dir = TempDir::new("keycheck");
        let mut s = Store::open(&dir.db()).unwrap();
        assert_eq!(s.key_check().unwrap(), None);
        s.set_key_check(b"first").unwrap();
        assert!(matches!(s.set_key_check(b"second"), Err(StoreError::KeyCheckExists)));
        assert_eq!(s.key_check().unwrap().as_deref(), Some(&b"first"[..]));
    }

    #[test]
    fn knows_when_a_key_must_already_exist() {
        let dir = TempDir::new("needkey");
        let mut s = Store::open(&dir.db()).unwrap();
        assert!(!s.needs_existing_key().unwrap());
        s.append("a", b"x").unwrap();
        assert!(s.needs_existing_key().unwrap());

        let dir2 = TempDir::new("needkey2");
        let mut s2 = Store::open(&dir2.db()).unwrap();
        s2.mark_key_created().unwrap();
        assert!(s2.needs_existing_key().unwrap());
    }

    #[test]
    fn two_processes_can_open_a_new_file_at_the_same_time() {
        // Two app processes starting together on a fresh machine both create the file. Both
        // must end up with a working store, not one of them failing until the app restarts.
        // Fresh file: the race is on switching to WAL. File already in WAL (the first start
        // died before creating the tables): the race is on creating the tables.
        for round in 0..80 {
            let dir = TempDir::new("open-race");
            let path = dir.db();
            if round % 2 == 1 {
                let c = Connection::open(&path).unwrap();
                c.pragma_update(None, "journal_mode", "WAL").unwrap();
            }
            let start = std::sync::Barrier::new(2);
            let open = || {
                start.wait();
                Store::open(&path).map(|_| ())
            };
            let (a, b) = std::thread::scope(|scope| {
                let a = scope.spawn(open);
                let b = scope.spawn(open);
                (a.join().unwrap(), b.join().unwrap())
            });
            assert!(a.is_ok() && b.is_ok(), "round {round}: {a:?} / {b:?}");
        }
    }

    #[test]
    fn leaves_a_file_from_a_newer_version_alone() {
        let dir = TempDir::new("newer");
        {
            let s = Store::open(&dir.db()).unwrap();
            s.conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1).unwrap();
        }
        assert!(matches!(Store::open(&dir.db()), Err(StoreError::NewerSchema)));
    }

    #[test]
    fn a_failed_compaction_changes_nothing() {
        // Make each half of a compaction fail in turn: neither half may stay done alone.
        for failing in ["BEFORE INSERT ON snapshots", "BEFORE UPDATE ON snapshots", "BEFORE DELETE ON updates"] {
            let dir = TempDir::new("atomic");
            let mut s = Store::open(&dir.db()).unwrap();
            let u1 = s.append("a", b"u1").unwrap();
            s.compact("a", b"snap-1", u1).unwrap();
            let u2 = s.append("a", b"u2").unwrap();
            let before = s.load("a").unwrap();
            s.conn
                .execute_batch(&format!("CREATE TEMP TRIGGER fail {failing} BEGIN SELECT RAISE(ABORT, 'injected'); END;"))
                .unwrap();
            assert!(matches!(s.compact("a", b"snap-2", u2), Err(StoreError::Sqlite(_))), "{failing}");
            s.conn.execute_batch("DROP TRIGGER fail").unwrap();
            assert_eq!(s.load("a").unwrap(), before, "{failing}: half a compaction was kept");
        }
    }

    const CHILD_ENV: &str = "GHICHU_STORE_CRASH_CHILD_DB";
    const CRASH_DOCS: u8 = 5;

    /// Self-checking payload for update number `seq` of document `doc`: a torn, mixed-up or
    /// misfiled write fails `parse_update`.
    fn update_for(doc: u8, seq: u64) -> Vec<u8> {
        let len = 64 + (seq % 4096) as usize;
        let mut out = vec![doc];
        out.extend(seq.to_be_bytes());
        out.extend((0..len).map(|i| (seq as usize).wrapping_mul(31).wrapping_add(i + doc as usize) as u8));
        out
    }

    fn parse_update(doc: u8, blob: &[u8]) -> Option<u64> {
        let seq = u64::from_be_bytes(blob.get(1..9)?.try_into().ok()?);
        (update_for(doc, seq) == blob).then_some(seq)
    }

    /// A snapshot records the last update number it covers.
    fn snapshot_for(doc: u8, upto_seq: u64) -> Vec<u8> {
        let mut out = b"snap".to_vec();
        out.extend(update_for(doc, upto_seq));
        out
    }

    /// What a document holds: the number its snapshot covers up to (0 if none), then the
    /// number of each stored update in order. Panics on a torn blob.
    fn stored_seqs(s: &mut Store, doc: u8) -> (u64, Vec<u64>) {
        let loaded = s.load(&format!("d{doc}")).unwrap();
        let covered = loaded.snapshot.map_or(0, |b| {
            parse_update(doc, b.strip_prefix(b"snap").expect("torn snapshot")).expect("torn snapshot")
        });
        let seqs = loaded.updates.iter().map(|u| parse_update(doc, &u.blob).expect("torn update")).collect();
        (covered, seqs)
    }

    /// Not a test on its own: the writer that `survives_being_killed_mid_write` kills.
    /// Numbers each document's updates 1, 2, 3… carrying on from what the last (killed)
    /// writer committed, and compacts every 10th.
    #[test]
    #[ignore]
    fn crash_writer_child() {
        let Ok(path) = std::env::var(CHILD_ENV) else { return };
        let mut s = Store::open(Path::new(&path)).unwrap();
        let mut next: Vec<u64> = (0..CRASH_DOCS)
            .map(|d| {
                let (covered, seqs) = stored_seqs(&mut s, d);
                seqs.last().copied().unwrap_or(covered) + 1
            })
            .collect();
        // Stop on its own if the parent died before killing it (e.g. Ctrl+C during the test).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        for n in 0u64.. {
            if std::time::Instant::now() >= deadline {
                return;
            }
            let d = (n % CRASH_DOCS as u64) as u8;
            let seq = next[d as usize];
            let id = s.append(&format!("d{d}"), &update_for(d, seq)).unwrap();
            if seq % 10 == 0 {
                s.compact(&format!("d{d}"), &snapshot_for(d, seq), id).unwrap();
            }
            next[d as usize] = seq + 1;
        }
    }

    #[test]
    fn survives_being_killed_mid_write() {
        let dir = TempDir::new("crash");
        let path = dir.db();
        Store::open(&path).unwrap();
        let mut newest = [0u64; CRASH_DOCS as usize];
        for round in 0..3 {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "store::tests::crash_writer_child", "--ignored", "--nocapture", "--test-threads=1"])
                .env(CHILD_ENV, &path)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(400 + round * 150));
            child.kill().unwrap();
            child.wait().unwrap();

            let mut s = Store::open(&path).unwrap();
            let integrity: String = s.conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
            assert_eq!(integrity, "ok", "round {round}");
            let before: u64 = newest.iter().sum();
            for d in 0..CRASH_DOCS {
                let (covered, seqs) = stored_seqs(&mut s, d);
                let expected: Vec<u64> = (covered + 1..=covered + seqs.len() as u64).collect();
                assert_eq!(seqs, expected, "round {round}, d{d}: an update was lost or duplicated");
                let now = covered + seqs.len() as u64;
                let prev = newest[d as usize];
                assert!(now >= prev, "round {round}, d{d}: committed updates were lost ({prev} -> {now})");
                newest[d as usize] = now;
            }
            assert!(newest.iter().sum::<u64>() > before, "round {round}: the writer wrote nothing before it was killed");
        }
    }
}
