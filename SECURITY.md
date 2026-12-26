# Security

## Reporting a problem

Use **Report a vulnerability** on the repository's
[Security tab](https://github.com/IsaakVervenne/artscii-bench/security/advisories/new). It stays private until there is
a fix. This is a hobby project by one person, so expect a first answer within a week or two. Only the latest version on
`main` gets fixes.

## What this app protects against

Every piece ArtSCII shows is code written by a language model or pasted by hand, and it runs in your browser. ArtSCII
treats it as hostile. A piece should not be able to read the app's data, call its API as you, reach the network, or
learn which model it is scored against.

## How a piece is contained

| Layer | What it does | Test |
|---|---|---|
| Separate origin | A second server (port 8788) serves pieces and nothing else. It sets no cookies and has no API | `apps/server/src/render/auth-boundary.test.ts` |
| Signed links | A piece opens only through a link signed with a local key, valid for at most 15 minutes | `apps/server/src/render/signing.test.ts` |
| Content Security Policy | `default-src 'none'`, `connect-src 'none'`, no frames, no forms, inline code only, framed by the app only | `apps/server/src/render/render-app.test.ts` |
| Sandbox, twice | The iframe and the policy both say `sandbox allow-scripts allow-pointer-lock`, without `allow-same-origin`. The piece gets an opaque origin: no cookies, no storage, also when its link is opened directly | `apps/server/src/render/sandbox.browser.test.ts`, `apps/web/src/sandbox-guard.test.ts` |
| No fullscreen permission | The page around the piece goes fullscreen, never the piece itself, so it cannot draw a fake browser bar | `apps/web/src/components/OutputFrame.browser.test.ts` |
| State changes need a header | Every write to the API needs `X-ArtSCII-Request: 1`, which a sandboxed frame or a form cannot send | `apps/server/src/security/` |
| Blind scoring | The scoring page gets a handle per session, never an id, a time or a model name | `apps/server/src/scores/blind-network.browser.test.ts` |
| Bounded reading | The server reads a piece to add the shim and to run its checks. The work is capped, so a crafted piece cannot hang the app; the slowest one known takes about 2 seconds at 2 MB | `apps/server/src/render/shim.test.ts`, `apps/server/src/checks/static.test.ts` |
| Capture worker | Screenshots and clips come from a separate browser that blocks every request except the piece's own link and resolves no other host name | `workers/capture/src/harness/guard.browser.test.ts` |

`apps/server/test/fixtures/hostile/hostile.html` is a piece that tries storage, `fetch`, WebSockets, WebRTC, pop-ups,
navigation and more. The browser tests load it in Chromium on every CI run and record what gets out.

## What remains possible

- **A piece can navigate its own frame** to an outside address and put data in that address. No browser has a policy
  against it. The frame holds nothing secret, so what leaks is that you opened the piece. The `no-navigation` check
  warns about links and code that do this.
- **DNS lookups and WebRTC** are blocked only in part: a piece that builds a fresh JavaScript realm can undo the script
  that removes WebRTC. The same limit on what can leak applies.
- **A piece can use your CPU, GPU and memory** while it is open. Closing the page stops it.
- **A bug in the browser's sandbox** would get past all of this. Keep your browser up to date.
- **Chromium in the capture worker runs with `--no-sandbox` by default**, as Playwright starts it. Outside a container
  its own process is then the only boundary around a piece, apart from the request guard. Set
  `ARTSCII_CAPTURE_CHROMIUM_SANDBOX=on` where your system allows it, or use the image in
  [`deploy/docker/`](deploy/docker/README.md), which turns it on. You can also run without the worker:
  `npm run dev -w @artscii/server` and `npm run dev -w @artscii/web`.
- **The T3 runner starts agents with full rights on their host.** It is off by default. Read
  [docs/t3-runner.md](docs/t3-runner.md) before you turn it on.

## Running it for more than yourself

The app listens on `127.0.0.1` without sign-in. It then refuses requests with the usual proxy headers or with another
host name, but it cannot see a proxy that sends neither, so set `ARTSCII_AUTH=on` behind any proxy. With that setting,
or any other `HOST`, sign-in with a token is required, and every address must be https unless it is loopback. The app
and the render origin then need two different host names; `.env.example` explains the settings. It was built for one
person on a private network and has not been reviewed for use as a public service.
