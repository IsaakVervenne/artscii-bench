# Rubrics

Rubric versions for human and AI scoring. The rules are in
[ADR 0006](../docs/decisions.md#adr-0006).

```text
rubrics/
  v<N>.yaml     one file per rubric version
  lock.json     released versions: file hash and release time
```

**A released rubric is frozen.** Scores point at its exact anchors and weights. A changed rubric is a new
file `v<N+1>.yaml`; the old one stays. `npm test` fails when a released file no longer matches `lock.json`,
and the server refuses to start in that case or when a released file differs from the row it imported
earlier.

## Rubric file

```yaml
version: 1               # the file name, v1.yaml
title: Rubric v1
criteria:
  - id: fidelity         # lowercase, hyphens; the key in a score's criteria
    name: Fidelity
    weight: 1.5          # weight in the overall mean
    tiers: [static, animated, interactive, media]   # where it applies; elsewhere it is n/a
    anchors:
      1: Ignores the brief
      3: Subject recognisable, parts missing
      5: Everything asked for, visibly
```

The schema is `rubricSchema` in `@artscii/shared/scores`. Every tier needs at least one criterion.

**Overall score:** the weighted mean of the criteria that apply to the tier, mapped to 0 to 100 (1 is 0, 5 is
100). A human score gives every applicable criterion a whole number from 1 to 5; criteria that do not apply
are `n/a`.

## Releasing

1. Add `rubrics/v<N>.yaml`. Until it is released it is a draft: the server does not import it, so nothing
   can be scored with it.
2. `npm run rubrics:release -- v<N>`. It validates the file and refuses an existing entry.
3. Commit the file and `lock.json` together.

Before the release is merged no score can point at it, so a reviewer may still change the file: edit it,
delete its entry in `lock.json` and release it again. A local database that already imported the old text
refuses to start; delete that `DATA_DIR`. After the merge, only a new version.

## Judge briefs

`briefs/v<N>.md` is the brief an AI judge gets ([ADR 0019](../docs/decisions.md#adr-0019)): a template the
server fills with a piece id (never the output's ULID), the prompt, the newest released rubric with its anchors,
the staged file names and the answer's shape. A released brief is frozen too: its SHA-256 (LF line endings) is in `JUDGE_BRIEFS` in
`@artscii/shared/judges`, the server refuses to compose from a changed file, and `npm test` fails on it. A changed
brief is `v<N+1>.md` with a new entry there; `JUDGE_BRIEF_VERSION` picks the one new judge runs use. The brief
never holds an output's source: the judge reads it from the staged `source.untrusted.txt`.
