# The T3 runner (optional)

You do not need this page to use ArtSCII. Without the runner you copy a prompt into any model yourself and add the
answer under "New manual run".

With the runner, ArtSCII sends prompts to models by itself through [T3 Code](https://t3.codes), an app that drives
coding agents such as Claude Code and Codex. It starts one thread per run with the `t3` command, waits, collects the
HTML file, and archives the thread. The launch page, run board, follow-ups, usage limits and AI judge runs all use it.

## Before you turn it on

- **It spends your subscription or API limits.** One launch is prompts × models × repeats. The launch page shows the
  number of turns before you start.
- **Agents run with full access on that machine**, like any thread started with the `t3` command. Use a machine or user
  account where that is acceptable.
- **Check your provider's terms.** Some restrict automated use of a consumer subscription;
  [Anthropic's consumer terms](https://www.anthropic.com/legal/consumer-terms), for example, allow it only with an API
  key or where Anthropic explicitly permits it.
- **It depends on commands that can change.** It was built between November and December 2026 against T3 Code nightly
  builds, from `v0.1.13-nightly.20261125` to `v0.1.14-nightly.20261203`. I found no public documentation for
  `t3 thread start`, `send`, `show` and `list`, so an update of T3 Code can break the runner.
  `runner/src/t3cli/contract.test.ts` checks the shapes it relies on against recorded output.
- **Token counts come from T3's internal state database**, which is not documented either. When its layout differs, the
  counts are left empty and runs go on.

## Trying the launch page without T3

```sh
ARTSCII_FAKE_LAUNCHER=1 DATA_DIR=./data/fake npm run dev
```

This offers made-up hosts and accounts, "runs" take a few seconds and return a canned tulip, and nothing leaves your
machine. In PowerShell, put `ARTSCII_FAKE_LAUNCHER=1` and `DATA_DIR=./data/fake` in `.env` instead. Fake runs never
count in the results.

## Running it inside the server

On the machine where T3 Code runs, set in `.env`:

```sh
ARTSCII_T3_RUNNER=1
```

Restart `npm run dev`. If `t3` is not in `~/.local/bin` (Linux) or `~/.t3/bin` (Windows), set `T3_CLI` to its path. Then
open Settings → Accounts and give each account a label. The judge settings name accounts by these labels; the default
panel uses `Claude 1` and `Claude 2` as examples, so change it to yours.

The runner makes one folder per run under `~/.local/share/artscii-runner` (Linux) or `%LOCALAPPDATA%\artscii-runner`
(Windows). `ARTSCII_RUNNER_ROOT` moves it; it may not be inside a git checkout.

## The one-time sign-in

The `t3` command can neither stop a turn nor archive a thread. The runner does both through T3's `/mcp` endpoint, which
needs your approval once per machine. Without it runs still work, but a turn past its timeout keeps running in T3 and
finished threads stay in the sidebar; the run board lists them.

1. Open T3 Code, so its server runs.
2. Run `npm run mcp-signin -w @artscii/runner`. It prints a link and waits 10 minutes.
3. Open the link in a browser where T3 Code is signed in, and approve. Read-only access is not enough.
4. Set `ARTSCII_T3_MCP=1` in `.env` and restart.

The credential can operate every thread on that machine. It stays in `config/mcp-credential.json` in the runner's
folder. When it expires, repeat these steps.

## Running it as its own process

When the server runs somewhere else, each T3 machine can run the runner by itself.
[`deploy/runner/`](../deploy/runner/README.md) has a systemd service, a Windows start script and the settings.

## What was tested

The adapter, the runner and the sign-in are tested against a fake `t3` command and a fake `/mcp` endpoint, and the author
has run real batches through it. The systemd service and the Windows start script have not been tried outside that one
setup.
