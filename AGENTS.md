# Working on this code

For people and coding agents who change a fork of ArtSCII. [README.md](README.md) says what the app does;
[docs/decisions.md](docs/decisions.md) explains the numbers after `ADR` in the comments.

## Layout

npm workspaces, Node 24, strict TypeScript. The server runs its `.ts` files directly, so imports end in `.ts` and only
erasable syntax is allowed (no `enum`, no `namespace`).

| Path | What |
|---|---|
| `apps/web/` | Vite and React UI: pages in `src/pages/`, themes in `src/themes/` |
| `apps/server/` | Fastify API, SQLite (`src/db/`, `migrations/`), and the render origin (`src/render/`) |
| `packages/shared/` | Types and Zod schemas, imported as `@artscii/shared/<domain>` |
| `workers/capture/` | Stills, checks and clips, with Playwright's Chromium and ffmpeg |
| `runner/` | The optional T3 runner |
| `prompts/`, `rubrics/` | Released versions, locked by hash |
| `examples/` | The pieces `npm run demo` loads |

| Command | Does |
|---|---|
| `npm run dev` | Server, render origin, UI and capture worker |
| `npm run check` | Lint, typecheck, tests and build |
| `npx vitest run <path>` | Some of the tests; `*.browser.test.ts` need `npx playwright-core install chromium-headless-shell` |
| `npm run format` | Prettier |

## Rules, with their reasons

**Untrusted output**
- Never show an output outside `SandboxedIframe`, and never give an iframe `allow-same-origin` or a fullscreen
  permission. The piece could then read the app's storage and call the API as the user.
- Never let an output reach the network. It would not be self-contained, it would change when a CDN does, and it could
  send data out.
- Load a piece in the capture browser only through its signed link, behind `workers/capture/src/harness/guard.ts`.
- Do not paste an output's source into an agent's prompt. A judge gets it as a file marked untrusted.
- A pattern that reads a piece must take linear time on any input, and comments end only through `commentEnd()`. The API
  shares its process with the render listener and the static checks, so one slow pattern hangs all of it.
- Start Chromium and ffmpeg with `childEnv()`, never with the whole environment, which can hold tokens.

**Honest results**
- Never edit a released prompt, preamble, rubric or judge brief. Add a version. Scores for two texts must not mix.
- Every query that counts or ranks runs uses `countedRun('<alias>')`, and every query on scores `countedScore('<alias>')`.
  Runs flagged as a mistake and fake runs would count otherwise.
- In scoring mode, never send an id, a time, a model or a host to the browser.
- A check that could give another verdict gets a new version in `CHECKS`; stored results are never changed.

**Server**
- No state change on a GET, and every write needs the `X-ArtSCII-Request` header (`STATE_CHANGE_HEADERS`).
- Register API routes in `registerApiRoutes` with a `config.auth`; a test walks them.
- No token in a URL, a log line, or any response but the one that creates it.
- Applied migrations are checked by hash. Add a new file, never change an old one.

**T3 runner**
- Look for a run's existing thread before starting one, or a repeated job spends the limit twice.
- Never derive an account or a model family from an instance id or a model name alone.
- Never store or upload a whole T3 cache file. They hold account emails.

**Other**
- Start ffmpeg only through `runFfmpeg`, which bounds it.
- No runtime data in git: databases, model outputs, screenshots, `.env`.
- Build paths with `path.join` and URLs with `pathToFileURL`; the tests run on Windows too.
