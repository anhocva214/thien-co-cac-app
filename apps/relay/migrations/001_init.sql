-- Accounts, devices, sessions and end-to-end encrypted notes.
-- The server stores no password, no key that can decrypt a note, and no note content.
-- Runs inside the schema chosen by the migration runner (search_path); no schema names here.

CREATE TABLE accounts (
  id                 uuid PRIMARY KEY,
  email_norm         text NOT NULL UNIQUE CHECK (char_length(email_norm) BETWEEN 3 AND 254),
  -- OPAQUE registration record (the server cannot derive the password from it).
  opaque_record      text NOT NULL CHECK (char_length(opaque_record) <= 1024),
  identity_sign_pub  bytea NOT NULL CHECK (octet_length(identity_sign_pub) = 32),
  identity_box_pub   bytea NOT NULL CHECK (octet_length(identity_box_pub) = 32),
  -- masterKey wrapped by the password-derived key and by the recovery-phrase key
  -- (24-byte nonce + 32-byte key + 16-byte tag).
  master_by_password bytea NOT NULL CHECK (octet_length(master_by_password) = 72),
  master_by_recovery bytea NOT NULL CHECK (octet_length(master_by_recovery) = 72),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  id           uuid PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  sign_pub     bytea NOT NULL UNIQUE CHECK (octet_length(sign_pub) = 32),
  -- Signature by the account identity key over (account id, device key).
  cert         bytea NOT NULL CHECK (octet_length(cert) = 64),
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
CREATE INDEX devices_account_idx ON devices (account_id);

CREATE TABLE sessions (
  -- SHA-256 of the 32-byte bearer token; the token itself is never stored.
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  device_id  uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_device_idx ON sessions (device_id);

CREATE TABLE notes (
  id            text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{8,64}$'),
  owner_account uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  -- Last sequence number handed out; bumped under this row's lock so seqs never repeat.
  last_seq      bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE note_members (
  note_id     text NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  account_id  uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('editor', 'viewer')),
  -- The note's document key sealed to this member's account box key.
  wrapped_key bytea NOT NULL CHECK (octet_length(wrapped_key) BETWEEN 48 AND 120),
  PRIMARY KEY (note_id, account_id)
);
CREATE INDEX note_members_account_idx ON note_members (account_id);

CREATE TABLE note_updates (
  note_id     text NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  seq         bigint NOT NULL CHECK (seq > 0),
  v           smallint NOT NULL,
  snapshot_id text NOT NULL CHECK (char_length(snapshot_id) BETWEEN 8 AND 64),
  clock       bigint NOT NULL CHECK (clock >= 0),
  signer_pub  bytea NOT NULL CHECK (octet_length(signer_pub) = 32),
  nonce       bytea NOT NULL CHECK (octet_length(nonce) = 24),
  ct          bytea NOT NULL CHECK (octet_length(ct) <= 700000),
  sig         bytea NOT NULL CHECK (octet_length(sig) = 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, seq)
);

CREATE TABLE signer_clocks (
  note_id    text NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  signer_pub bytea NOT NULL CHECK (octet_length(signer_pub) = 32),
  last_clock bigint NOT NULL CHECK (last_clock >= 0),
  PRIMARY KEY (note_id, signer_pub)
);
