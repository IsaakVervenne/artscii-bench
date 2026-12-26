-- An account the user does not use is kept out of new launches and judge panels. The flag sits on the
-- account row, one per hashed account key, so it holds on every host that reports the account (ADR 0024).
-- Default 1: a new account the runner seeds is usable until the user marks it otherwise. Runs already made on the
-- account keep counting; the flag stops only new work.
ALTER TABLE account ADD COLUMN usable INTEGER NOT NULL DEFAULT 1 CHECK (usable IN (0, 1));
