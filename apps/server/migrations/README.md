# Migrations

Plain SQL, applied by `src/db/migrate.ts` when the server starts.

- **Name:** `<YYYYMMDD>T<HHMM>-<unit>-<slug>.sql`, e.g. `20261201T1000-p1-3-runs.sql`. The timestamp is when
  you wrote it; the unit is the roadmap id. Two parallel PRs never pick the same name.
- **Order:** files apply in name order. A file that sorts before one already applied (an older PR merged
  later) is still applied on the next start.
- **Never edit an applied file.** The runner stores each file's SHA-256 in `schema_migrations` and refuses to
  start when an applied file changed. Put the change in a new file.
- Each file runs in its own transaction. Do not write `BEGIN` or `COMMIT`, and leave out statements that cannot
  run inside a transaction, such as `VACUUM` or `PRAGMA journal_mode`.
