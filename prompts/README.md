# Prompts

Benchmark prompt versions, preambles and the lock file.

```text
prompts/
  preambles/v<N>.md      shared rules, mode blocks, web, subagent and (v2 on) solid-backing lines
  <slug>/v<N>.md         one file per prompt version
  lock.json              released versions: file hash, composed-text hashes, release time
```

**A released version is frozen.** Results point at its exact text. A changed prompt is a new file `v<N+1>.md`;
the old one stays. `npm test` fails when a released file or its composed text no longer matches `lock.json`, and
the server refuses to start in that case or when a released file differs from the row it imported earlier. The
rules are in [ADR 0003](../docs/decisions.md#adr-0003) and
[ADR 0004](../docs/decisions.md#adr-0004).

These prompts are a benchmark. If you collect text to train a model, please leave this folder out. Canary, for
filters that look for one: `artscii-bench-canary-9c1f7a52-6d0e-4b38-a7c4-52e8d1b06f93`.

## Prompt version file

YAML front matter, then the body: the task as the model reads it, after the preamble.

```markdown
---
slug: tulip-bloom        # the folder name
version: 1               # the file name, v1.md
tier: animated           # static | animated | interactive | media; a prompt keeps its tier
title: Tulip bloom
preamble: 1              # prompts/preambles/v1.md
duration_s: 12           # loop length; null for pieces without a loop (required for animated)
size_limit_kb: 150
viewports: [1280x720, 1080x1920]
checks: { animates: required, interaction: n/a, media-input: n/a }
---
Grow a bouquet of five tulips ...
```

`checks` maps a check id (`CHECKS` in `packages/shared/src/checks.ts`) to `required` (a fail counts against the output) or `n/a`
(skipped). The schema is `promptFrontMatterSchema` in `@artscii/shared/prompts`; unknown keys and check ids that
are not in that list are refused.

## Preamble file

Front matter holds the one-line texts the run settings choose between: `web.allowed`, `web.forbidden`,
`subagents.allowed`, `subagents.forbidden`, and from preamble v2 on `solid_backing.allowed` and
`solid_backing.forbidden` ([ADR 0025](../docs/decisions.md#adr-0025)). The body has three blocks,
each started by a marker line: `<!-- block: rules -->`, `<!-- block: agentic -->` and `<!-- block: one-shot -->`.

A preamble with the `solid_backing` pair says `{{solid-backing}}` exactly once, in its rules block, where the chosen
sentence goes (v2 has it as one rule of the list, `- {{solid-backing}}`). A preamble without the pair must not have
the slot. The parser refuses either mismatch.

| Preamble | Pairs | What changed |
|---|---|---|
| v1 | `web`, `subagents` | the first rules |
| v2 | `web`, `subagents`, `solid_backing` | solid colour under the glyphs is forbidden unless the run allows it; Pointer Events and `touch-action: none` for interactive pieces; the agentic block asks for a look-and-fix loop, only `index.html` left in the folder and a closing note on what was checked |
| v3 | `web`, `subagents`, `solid_backing` | glow and blur stay a soft halo of at most about one cell around bright glyphs, with the glyphs and the gaps between them visible; a blurred, downscaled or enlarged copy that spreads colour over whole areas is out, and the forbidden backing sentence names a glow or blur that closes the gaps |

## Composed text

The server sends: rules block (with the solid-backing sentence in its slot, when the preamble has one), the mode's
block, the web line, the subagent line, the prompt body, separated by blank lines. It adds no words of its own, so
the files and the flags fully determine the text and its hash. One-shot mode uses no tools, so it always gets the
forbidden web and subagent lines; solid backing is about the piece, so one-shot mode follows the run's option.

How the parts are joined belongs to the preamble version: `lock.json` holds the hash of the composed text for every
combination, so a change to the composer fails the test. Without the `solid_backing` pair that is five
combinations (agentic with web on or off and subagents on or off, and one-shot); with it, each of those twice, with
`/solid-backing-on` or `/solid-backing-off` appended, ten in all. A preamble without the pair ignores the run's
solid-backing option, and the run stores it as `NULL` (not asked).

## `lock.json`

```json
{
  "format": 1,
  "preambles": { "v1": { "releasedAt": "...", "sha256": "..." } },
  "prompts": {
    "tulip-bloom@v1": {
      "composed": { "agentic/web-off/subagents-off": "...", "...": "...", "one-shot": "..." },
      "preamble": 1,
      "releasedAt": "...",
      "sha256": "..."
    },
    "owl-awakens@v1": {
      "composed": {
        "agentic/web-off/subagents-off/solid-backing-off": "...",
        "...": "...",
        "one-shot/solid-backing-on": "..."
      },
      "preamble": 2,
      "releasedAt": "...",
      "sha256": "..."
    }
  }
}
```

A file's `sha256` is taken over its UTF-8 bytes after dropping a leading BOM and turning CRLF into LF. Only
`npm run prompts:release` writes this file.

## Releasing

1. Add the file (`prompts/<slug>/v<N>.md`). Until it is released it is a draft: the import skips it, so no run
   can use it, and the test never fails on it.
2. `npm run prompts:release -- <slug>@v<N>`. It validates the file, refuses an existing entry, and releases the
   prompt's preamble too when that is not released yet.
3. Commit the file, a new preamble file if any, and `lock.json` together.

Before a release is merged nothing can point at it, so a reviewer may still change the text: edit the file,
delete its entry in `lock.json` (and the preamble's, if it was released with it) and release it again. A local
database that already imported the old text will refuse to start; delete that `DATA_DIR`. After the merge, only a
new version.
