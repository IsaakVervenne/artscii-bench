# Standalone runner

Optional: read [docs/t3-runner.md](../../docs/t3-runner.md) first.

The ArtSCII runner drives benchmark runs through the `t3` CLI of the machine it runs on (ADR 0001). During
development `npm run dev` with `ARTSCII_T3_RUNNER=1` runs it inside the server. When the server runs elsewhere
(a Docker host, for example), each T3 host runs it as a process of its own, `runner/src/main.ts`, which
connects out to the server's runner API with a runner token (ADR 0012) and long-polls for its host's jobs. Nothing
on the T3 host listens on a port, and no T3 credential or cache file leaves it (ADR 0013 has the design).

This folder holds what a T3 host needs:

| File | What |
|---|---|
| `artscii-runner.service` | systemd user service for Linux, running as the T3 user |
| `start-runner.ps1` | start script for Windows, restarting the runner after a crash |
| `runner.env.example` | the runner's settings; the real file lives outside git |

## Before you start

- The T3 host runs T3 Code as the user the runner will run as, and has Node 24 or later.
- The server is reachable from the host over https, or runs on the same machine.
- One runner per host. Do not run the server's in-process runner (`ARTSCII_T3_RUNNER=1`) for the same host
  as well: both would claim that host's jobs.

## Install on Linux

As the T3 user:

```sh
git clone https://github.com/IsaakVervenne/artscii-bench.git ~/artscii-bench && cd ~/artscii-bench
npm ci --omit=dev -w @artscii/runner            # only the runner's packages, about 36 MB
mkdir -p ~/.config/artscii-runner && chmod 700 ~/.config/artscii-runner
cp deploy/runner/runner.env.example ~/.config/artscii-runner/runner.env
# paste the runner token (see "Token" below) into this file, then:
chmod 600 ~/.config/artscii-runner/token
# edit runner.env: ARTSCII_SERVER_URL, ARTSCII_RUNNER_TOKEN_FILE, ARTSCII_RUNNER_HOST_ID
install -D -m 644 deploy/runner/artscii-runner.service ~/.config/systemd/user/artscii-runner.service
# edit the three CHANGE lines in the service file (checkout, PATH, node)
systemctl --user daemon-reload && systemctl --user enable --now artscii-runner
loginctl enable-linger "$USER"                  # keeps it running after logout and starts it at boot
journalctl --user -u artscii-runner -f          # JSON lines; "runner started" names the host and server
```

## Install on Windows

In PowerShell, as the T3 user, from the checkout:

```powershell
npm ci --omit=dev -w @artscii/runner
New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\artscii-runner" | Out-Null
Copy-Item deploy\runner\runner.env.example "$env:LOCALAPPDATA\artscii-runner\runner.env"
# put the token in a file and set ARTSCII_RUNNER_TOKEN_FILE to its full path; edit the other keys
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\runner\start-runner.ps1
```

To start it at logon:

```powershell
$script = (Resolve-Path deploy\runner\start-runner.ps1).Path
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
Register-ScheduledTask -TaskName 'ArtSCII runner' -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn)
```

## Token

Make a runner token for the host in Settings → Sign-in and tokens (kind runner, the host id), or on the server
with `npm run auth -- create runner --host <host-id>`. The secret shows once. It goes in a file only the T3 user
reads; the runner never prints or logs it and sends it only in the Authorization header.

To rotate: make a second token, swap the file, restart the runner, then revoke the old token. To cut a host off:
revoke all its runner tokens (Settings, or `npm run auth -- revoke-host <host-id>`); its runner stops with exit 2
at its next call.

## The /mcp sign-in

Stopping timed-out turns and archiving run threads need the one-time `/mcp` sign-in on each host
([`docs/t3-runner.md`](../../docs/t3-runner.md)). For a standalone
runner it reads the runner's env file instead of the repo's `.env`:

```sh
cd ~/artscii-bench/runner && node --env-file=$HOME/.config/artscii-runner/runner.env src/t3cli/mcp-signin-cli.ts
```

Then set `ARTSCII_T3_MCP=1` in the runner's env file and restart the runner.

## Exit codes and what to do

| Exit | Meaning | What to do |
|---|---|---|
| 0 | stopped by SIGTERM or Ctrl+C | nothing; each job it held (one per busy slot) is queued again when its lease runs out |
| 1 | a setting is wrong, or the server did not answer at start | read the last log line; the service restarts it after 10 s |
| 2 | the server refused the token, or the token is for another host | fix the token or `ARTSCII_RUNNER_HOST_ID`, then start it again; no automatic restart |

## Updating

`git pull`, `npm ci --omit=dev -w @artscii/runner`, then `systemctl --user restart artscii-runner` (or stop and
start the script on Windows). The runner and the server share the wire format in `packages/shared/src/runner.ts`,
so update the server first; the server refuses a body with fields it does not know.
