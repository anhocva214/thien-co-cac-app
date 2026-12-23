import { beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { deriveNoteSecrets, generateMasterKey, initCrypto, toBase64 } from "../src/index.ts";

beforeAll(async () => {
  await initCrypto();
});

describe("note secrets of an account", () => {
  it("are the same on every device of the account, so two devices never make two copies of a note", () => {
    const master = generateMasterKey();
    const a = deriveNoteSecrets(master, "notes-index");
    const b = deriveNoteSecrets(master.slice(), "notes-index");
    expect(a.noteId).toBe(b.noteId);
    expect(toBase64(a.docKey)).toBe(toBase64(b.docKey));
    expect(a.docKey).toHaveLength(32);
  });

  it("differ per note and per account, with ids the server accepts that do not show the local id", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), { minLength: 2, maxLength: 6 }),
        (ids) => {
          const [m1, m2] = [generateMasterKey(), generateMasterKey()];
          const all = [m1, m2].flatMap((m) => ids.map((id) => deriveNoteSecrets(m, id)));
          expect(new Set(all.map((s) => s.noteId)).size).toBe(all.length);
          expect(new Set(all.map((s) => toBase64(s.docKey))).size).toBe(all.length);
          for (const s of all) expect(s.noteId).toMatch(/^[A-Za-z0-9_-]{32}$/);
        },
      ),
      { numRuns: 50, seed: 7 },
    );
  });

  it("keep the public id and the key unrelated", () => {
    const s = deriveNoteSecrets(generateMasterKey(), "x");
    expect(toBase64(s.docKey).startsWith(s.noteId.slice(0, 8))).toBe(false);
  });

  it("refuse a wrong master key or an empty id", () => {
    expect(() => deriveNoteSecrets(new Uint8Array(31), "x")).toThrow();
    expect(() => deriveNoteSecrets(generateMasterKey(), "")).toThrow();
  });

  // Changing the derivation would cut every existing account off from its notes.
  it("never change for existing accounts", () => {
    const s = deriveNoteSecrets(new Uint8Array(32).fill(7), "notes-index");
    expect({ noteId: s.noteId, docKey: toBase64(s.docKey) }).toMatchInlineSnapshot(`
      {
        "docKey": "l8VIFwRNTUFepLfsFLS0y4p9D65XFMAQNuTOiCVWGFI",
        "noteId": "UQVoy51KlnB1l6NdYBoxM-ppKXN2itsF",
      }
    `);
  });
});
