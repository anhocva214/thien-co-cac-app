//! The local key: 32 random bytes that encrypt everything in the local database.
//! It lives in the OS credential store (Windows Credential Manager, this machine only; on
//! Android, encrypted by a key the system's Keystore never hands out), never in the database
//! file. The signed-in session is kept there too, as its own entry.
//!
//! Safety rule: a new key is made only for a database that has never had one and holds no
//! data. Otherwise a missing key is reported, so old notes are never overwritten with data
//! the old key cannot read.

use std::fmt;

use crate::store::{KeySetup, Store, StoreError};

pub const KEY_BYTES: usize = 32;
/// Windows keeps at most 2560 bytes in one credential.
pub const MAX_SESSION_BYTES: usize = 2048;

#[derive(Debug)]
pub enum KeyError {
    /// The database expects a key the credential store no longer has.
    Missing,
    /// The credential store holds something that is not a key of ours.
    Invalid,
    /// The credential store refused or failed; the message never contains the secret.
    #[allow(dead_code)] // detail kept for Debug output
    Unavailable(String),
    Store(StoreError),
}

impl KeyError {
    pub fn code(&self) -> &'static str {
        match self {
            KeyError::Missing => "key_missing",
            KeyError::Invalid => "key_invalid",
            KeyError::Unavailable(_) => "key_store_unavailable",
            KeyError::Store(e) => e.code(),
        }
    }
}

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl From<StoreError> for KeyError {
    fn from(e: StoreError) -> Self {
        KeyError::Store(e)
    }
}

/// Where the key is kept. Implemented by the OS store, and by a fake in tests.
pub trait SecretStore {
    fn get(&self) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, secret: &[u8]) -> Result<(), String>;
}

pub fn local_key(store: &mut Store, secrets: &dyn SecretStore) -> Result<[u8; KEY_BYTES], KeyError> {
    // The whole decision runs under the database write lock. Two app processes starting
    // together on a fresh machine would otherwise both see "no key, no data" and both create
    // a key; the second write to the OS store replaces the first, and every note the first
    // process saved is unreadable from then on.
    let setup = store.begin_key_setup()?;
    let key = find_or_create(&setup, secrets)?;
    setup.commit()?;
    Ok(key)
}

fn find_or_create(store: &KeySetup<'_>, secrets: &dyn SecretStore) -> Result<[u8; KEY_BYTES], KeyError> {
    if let Some(found) = secrets.get().map_err(KeyError::Unavailable)? {
        let key: [u8; KEY_BYTES] = found.try_into().map_err(|_| KeyError::Invalid)?;
        store.mark_key_created()?;
        return Ok(key);
    }
    if store.needs_existing_key()? {
        return Err(KeyError::Missing);
    }
    let mut key = [0u8; KEY_BYTES];
    getrandom::fill(&mut key).map_err(|e| KeyError::Unavailable(e.to_string()))?;
    secrets.set(&key).map_err(KeyError::Unavailable)?;
    // Read it back: hand out only a key that is really stored, or the notes written with it
    // would be lost at the next start.
    match secrets.get().map_err(KeyError::Unavailable)? {
        Some(stored) if stored == key => {}
        _ => return Err(KeyError::Unavailable("key did not persist".into())),
    }
    store.mark_key_created()?;
    Ok(key)
}

#[cfg(any(windows, target_os = "android"))]
pub mod os {
    use std::collections::HashMap;

    use keyring_core::{Entry, Error};

    use super::SecretStore;

    const SERVICE: &str = "com.ghichu.desktop";
    const LOCAL_KEY: &str = "local-key-v1";
    const SESSION: &str = "session-v1";

    /// One named secret in the OS store.
    pub struct OsSecret {
        user: &'static str,
    }

    impl OsSecret {
        pub fn local_key() -> Result<OsSecret, String> {
            Self::with_user(LOCAL_KEY)
        }

        pub fn session() -> Result<OsSecret, String> {
            Self::with_user(SESSION)
        }

        fn with_user(user: &'static str) -> Result<OsSecret, String> {
            static INIT: std::sync::Once = std::sync::Once::new();
            let mut result = Ok(());
            INIT.call_once(|| {
                #[cfg(windows)]
                let store = windows_native_keyring_store::Store::new();
                #[cfg(target_os = "android")]
                let store = android_native_keyring_store::Store::new();
                match store {
                    Ok(store) => keyring_core::set_default_store(store),
                    Err(e) => result = Err(e.to_string()),
                }
            });
            result.map(|_| OsSecret { user })
        }

        fn entry(&self) -> Result<Entry, String> {
            // "Local": kept on this machine, not copied to other machines with a roaming profile.
            let modifiers = if cfg!(windows) { HashMap::from([("persistence", "Local")]) } else { HashMap::new() };
            Entry::new_with_modifiers(SERVICE, self.user, &modifiers).map_err(|e| e.to_string())
        }

        /// Removes the secret; fine if there is none.
        pub fn clear(&self) -> Result<(), String> {
            match self.entry()?.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(e) => Err(e.to_string()),
            }
        }
    }

    impl SecretStore for OsSecret {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            match self.entry()?.get_secret() {
                Ok(secret) => Ok(Some(secret)),
                Err(Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }

        fn set(&self, secret: &[u8]) -> Result<(), String> {
            self.entry()?.set_secret(secret).map_err(|e| e.to_string())
        }
    }

    /// Touches the real Credential Manager under a test-only name and removes it after.
    /// Run by hand: `cargo test --lib -- --ignored real_credential_manager`.
    #[test]
    #[ignore]
    fn real_credential_manager_round_trip() {
        let cm = OsSecret::with_user("local-key-test-only").unwrap();
        cm.clear().unwrap();
        assert_eq!(cm.get().unwrap(), None);
        // As long as a session may be: the store must take all of it.
        let secret: Vec<u8> = (0..super::MAX_SESSION_BYTES).map(|i| i as u8).collect();
        cm.set(&secret).unwrap();
        let read = cm.get();
        cm.clear().unwrap();
        assert_eq!(read.unwrap(), Some(secret));
        assert_eq!(cm.get().unwrap(), None, "test credential removed");
        cm.clear().unwrap();
    }
}

/// No store chosen yet for this system (macOS, iOS): the app says so instead of keeping a key
/// somewhere weaker.
#[cfg(not(any(windows, target_os = "android")))]
pub mod os {
    const NONE: &str = "no key store on this system yet";

    pub struct OsSecret;

    impl OsSecret {
        pub fn local_key() -> Result<OsSecret, String> {
            Err(NONE.into())
        }
        pub fn session() -> Result<OsSecret, String> {
            Err(NONE.into())
        }
        pub fn clear(&self) -> Result<(), String> {
            Err(NONE.into())
        }
    }

    impl super::SecretStore for OsSecret {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Err(NONE.into())
        }
        fn set(&self, _secret: &[u8]) -> Result<(), String> {
            Err(NONE.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Thread-safe, so two "app processes" (threads with their own Store) can share it.
    #[derive(Default)]
    struct FakeSecrets {
        value: Mutex<Option<Vec<u8>>>,
        fail_set: bool,
        drop_writes: bool,
        /// Widens the gap between reading "no key" and storing one, as a slow OS store would.
        set_delay_ms: u64,
        sets: Mutex<usize>,
    }

    impl FakeSecrets {
        fn holding(v: Vec<u8>) -> FakeSecrets {
            FakeSecrets { value: Mutex::new(Some(v)), ..Default::default() }
        }
        fn sets(&self) -> usize {
            *self.sets.lock().unwrap()
        }
    }

    impl SecretStore for FakeSecrets {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.value.lock().unwrap().clone())
        }
        fn set(&self, secret: &[u8]) -> Result<(), String> {
            *self.sets.lock().unwrap() += 1;
            std::thread::sleep(std::time::Duration::from_millis(self.set_delay_ms));
            if self.fail_set {
                return Err("denied".into());
            }
            if !self.drop_writes {
                *self.value.lock().unwrap() = Some(secret.to_vec());
            }
            Ok(())
        }
    }

    fn temp_store(name: &str) -> (Store, std::path::PathBuf) {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("ghichu-key-{name}-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()));
        std::fs::create_dir_all(&dir).unwrap();
        (Store::open(&dir.join("ghichu.db")).unwrap(), dir)
    }

    #[test]
    fn makes_a_key_once_and_returns_the_same_one_after() {
        let (mut s, dir) = temp_store("once");
        let secrets = FakeSecrets::default();
        let k1 = local_key(&mut s, &secrets).unwrap();
        let k2 = local_key(&mut s, &secrets).unwrap();
        assert_eq!(k1, k2);
        assert_ne!(k1, [0u8; KEY_BYTES]);
        assert_eq!(secrets.sets(), 1);
        drop(s);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn never_replaces_a_lost_key_for_a_database_that_had_one() {
        let (mut s, dir) = temp_store("lost");
        local_key(&mut s, &FakeSecrets::default()).unwrap();
        // The credential is gone (Windows reinstalled, profile reset), the database is not.
        let empty = FakeSecrets::default();
        assert!(matches!(local_key(&mut s, &empty), Err(KeyError::Missing)));
        assert_eq!(empty.sets(), 0, "no new key was written");
        drop(s);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn never_makes_a_key_for_a_database_that_already_holds_data() {
        let (mut s, dir) = temp_store("data");
        s.append("a", b"ciphertext").unwrap();
        let empty = FakeSecrets::default();
        assert!(matches!(local_key(&mut s, &empty), Err(KeyError::Missing)));
        assert_eq!(empty.sets(), 0);
        drop(s);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_a_stored_value_of_the_wrong_size() {
        let (mut s, dir) = temp_store("size");
        let secrets = FakeSecrets::holding(vec![7u8; 31]);
        assert!(matches!(local_key(&mut s, &secrets), Err(KeyError::Invalid)));
        drop(s);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn hands_out_no_key_that_was_not_stored() {
        let (mut s, dir) = temp_store("unstored");
        let failing = FakeSecrets { fail_set: true, ..Default::default() };
        assert!(matches!(local_key(&mut s, &failing), Err(KeyError::Unavailable(_))));
        let dropping = FakeSecrets { drop_writes: true, ..Default::default() };
        assert!(matches!(local_key(&mut s, &dropping), Err(KeyError::Unavailable(_))));
        // Nothing was handed out, so a later start may still create the key.
        assert!(!s.needs_existing_key().unwrap());
        drop(s);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn two_processes_starting_together_end_up_with_one_key() {
        // Two app processes on a fresh machine: each has its own connection to the same file
        // and both reach the OS store. Only one may create the key; the other must get it.
        let (s1, dir) = temp_store("race");
        let s2 = Store::open(&dir.join("ghichu.db")).unwrap();
        let secrets = FakeSecrets { set_delay_ms: 200, ..Default::default() };
        let start = std::sync::Barrier::new(2);
        let run = |mut s: Store| {
            start.wait();
            local_key(&mut s, &secrets)
        };
        let (k1, k2) = std::thread::scope(|scope| {
            let a = scope.spawn(|| run(s1));
            let b = scope.spawn(|| run(s2));
            (a.join().unwrap(), b.join().unwrap())
        });
        assert_eq!(secrets.sets(), 1, "the key was created more than once");
        assert_eq!(k1.unwrap(), k2.unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }
}
