/**
 * Persistence for end-to-end encrypted notes. Holds ciphertext, signatures, membership and
 * each member's sealed copy of the document key; never a key that can open a note.
 */
import { fromBase64, toBase64 } from "@ghichu/crypto";
import type { NoteSummary, Role, WireUpdate } from "@ghichu/sync-protocol";
import { pgCode, toInt, withTx, type Db } from "./db.ts";

export type AppendResult = { ok: true; seq: number } | { ok: false; code: "stale_clock" };
export type GrantResult = "ok" | "not_found" | "forbidden" | "bad_request";

interface UpdateRow {
  seq: string;
  v: number;
  snapshot_id: string;
  clock: string;
  signer_pub: Buffer;
  nonce: Buffer;
  ct: Buffer;
  sig: Buffer;
}

export class NoteStore {
  constructor(private readonly db: Db) {}

  /** Creates the note with the caller as owner and editor. False if the id is taken. */
  async create(noteId: string, accountId: string, wrappedKey: string): Promise<boolean> {
    const key = fromBase64(wrappedKey);
    try {
      await withTx(this.db, async (tx) => {
        await tx.query("INSERT INTO notes (id, owner_account) VALUES ($1, $2)", [noteId, accountId]);
        await tx.query(
          "INSERT INTO note_members (note_id, account_id, role, wrapped_key) VALUES ($1, $2, 'editor', $3)",
          [noteId, accountId, key],
        );
      });
      return true;
    } catch (e) {
      if (pgCode(e) === "23505") return false;
      throw e;
    }
  }

  /** Owner adds or changes a member. Non-members get not_found, so ids cannot be probed. */
  async grant(noteId: string, me: string, member: string, role: Role, wrappedKey: string): Promise<GrantResult> {
    const note = (
      await this.db.query<{ owner_account: string; is_member: boolean }>(
        `SELECT n.owner_account,
                EXISTS (SELECT 1 FROM note_members m WHERE m.note_id = n.id AND m.account_id = $2) AS is_member
           FROM notes n WHERE n.id = $1`,
        [noteId, me],
      )
    ).rows[0];
    if (!note || !note.is_member) return "not_found";
    if (note.owner_account !== me) return "forbidden";
    if (member === me) return "bad_request";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(member)) return "not_found";
    try {
      await this.db.query(
        `INSERT INTO note_members (note_id, account_id, role, wrapped_key) VALUES ($1, $2, $3, $4)
         ON CONFLICT (note_id, account_id) DO UPDATE SET role = EXCLUDED.role, wrapped_key = EXCLUDED.wrapped_key`,
        [noteId, member, role, fromBase64(wrappedKey)],
      );
      return "ok";
    } catch (e) {
      if (pgCode(e) === "23503") return "not_found"; // no such account
      throw e;
    }
  }

  async membership(noteId: string, accountId: string): Promise<{ role: Role; wrappedKey: string } | null> {
    const row = (
      await this.db.query<{ role: Role; wrapped_key: Buffer }>(
        "SELECT role, wrapped_key FROM note_members WHERE note_id = $1 AND account_id = $2",
        [noteId, accountId],
      )
    ).rows[0];
    return row ? { role: row.role, wrappedKey: toBase64(row.wrapped_key) } : null;
  }

  async updatesSince(noteId: string, sinceSeq: number): Promise<{ seq: number; u: WireUpdate }[]> {
    const rows = (
      await this.db.query<UpdateRow>(
        `SELECT seq, v, snapshot_id, clock, signer_pub, nonce, ct, sig
           FROM note_updates WHERE note_id = $1 AND seq > $2 ORDER BY seq`,
        [noteId, sinceSeq],
      )
    ).rows;
    return rows.map((r) => ({
      seq: toInt(r.seq),
      u: {
        v: r.v,
        noteId,
        snapshotId: r.snapshot_id,
        clock: toInt(r.clock),
        signer: toBase64(r.signer_pub),
        nonce: toBase64(r.nonce),
        ct: toBase64(r.ct),
        sig: toBase64(r.sig),
      },
    }));
  }

  async lastClock(noteId: string, signer: string): Promise<number> {
    const row = (
      await this.db.query<{ last_clock: string }>(
        "SELECT last_clock FROM signer_clocks WHERE note_id = $1 AND signer_pub = $2",
        [noteId, fromBase64(signer)],
      )
    ).rows[0];
    return row ? toInt(row.last_clock) : 0;
  }

  /**
   * Stores a verified update. The clock check, the seq bump and the insert are one
   * transaction; the bump takes the note row lock, so seqs are gap-free and unique.
   */
  async append(u: WireUpdate): Promise<AppendResult> {
    if (u.clock <= 0) return { ok: false, code: "stale_clock" };
    const signer = fromBase64(u.signer);
    return withTx(this.db, async (tx) => {
      const clock = await tx.query(
        `INSERT INTO signer_clocks (note_id, signer_pub, last_clock) VALUES ($1, $2, $3)
         ON CONFLICT (note_id, signer_pub) DO UPDATE SET last_clock = EXCLUDED.last_clock
          WHERE signer_clocks.last_clock < EXCLUDED.last_clock
         RETURNING 1`,
        [u.noteId, signer, u.clock],
      );
      // No row: the stored clock is not older. Nothing was written, so committing is harmless.
      if (!clock.rowCount) return { ok: false, code: "stale_clock" } as const;
      const bumped = await tx.query<{ last_seq: string }>(
        "UPDATE notes SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq",
        [u.noteId],
      );
      const seq = toInt(bumped.rows[0]!.last_seq);
      await tx.query(
        `INSERT INTO note_updates (note_id, seq, v, snapshot_id, clock, signer_pub, nonce, ct, sig)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [u.noteId, seq, u.v, u.snapshotId, u.clock, signer, fromBase64(u.nonce), fromBase64(u.ct), fromBase64(u.sig)],
      );
      return { ok: true, seq } as const;
    });
  }

  /** Every note the account belongs to, so a new device can fetch them all. */
  async list(accountId: string): Promise<NoteSummary[]> {
    const rows = (
      await this.db.query<{ note_id: string; role: Role; wrapped_key: Buffer; last_seq: string }>(
        `SELECT m.note_id, m.role, m.wrapped_key, n.last_seq
           FROM note_members m JOIN notes n ON n.id = m.note_id
          WHERE m.account_id = $1 ORDER BY n.created_at`,
        [accountId],
      )
    ).rows;
    return rows.map((r) => ({ noteId: r.note_id, role: r.role, wrappedKey: toBase64(r.wrapped_key), lastSeq: toInt(r.last_seq) }));
  }
}
