# Decisions

Code comments refer to design decisions by number (`ADR 0002`). This page gives each one in a few lines: what was
chosen and why. The numbers are kept from the private repo where the app is developed.

## ADR 0001

**Runs go through the `t3` CLI, driven by a runner on each T3 host.** The CLI starts, messages and reads threads; T3's
`/mcp` endpoint is used only to stop a turn past its timeout and to archive a finished thread. Every run gets its own
folder and T3 project, so parallel runs do not overwrite each other. Before starting a thread the runner looks for the
one that belongs to the run, so a job that is claimed twice never spends a limit twice.

## ADR 0002

**Outputs are served from an origin of their own, inside a CSP sandbox.** A second listener has one route, behind a
signed link that expires within 15 minutes. Its policy starts at `default-src 'none'` and sandboxes the document without
`allow-same-origin`. The listener removes `<meta http-equiv="refresh">` and adds a small script that takes WebRTC away,
because the policy covers neither. [SECURITY.md](../SECURITY.md) lists what remains possible.

## ADR 0003

**Prompt versions are frozen files, guarded by a lock file.** Scores for two different texts must never be compared as if
they answered the same task. `prompts/lock.json` holds the hash of every released file and of every composed text; a test
and the server's start both fail on a difference. A typo fix is a new version.

## ADR 0004

**Lock entries carry their release time**, set once when a version is released, so every database agrees on it.

## ADR 0005

**Details the render origin settles beyond ADR 0002.** The shim gets a `<head>` of its own when the page has none, so it
always runs before the piece's first script. Meta refresh tags are found with the HTML tokenizer's rules and removed
until none is left. The render origin can never be listed as an app origin, so one output cannot frame another.

## ADR 0006

**Rubric versions are locked like prompts, and a human score fills in every criterion.** Each criterion that applies to
the prompt's tier gets 1 to 5; the overall score is their weighted mean on a scale of 0 to 100, computed on the server.
Scoring again with the same rubric edits the score, a later rubric adds one.

## ADR 0007

**Charts use visx for scales and axes, and plain SVG for the marks**, so a bar can be an ordinary link.

## ADR 0008

**Scoring mode knows outputs only by a handle.** An output's id starts with its save time and would give away the run
order. The handle is an HMAC of the id and the session's seed. The queue is sorted by handle, which cannot be undone
without the server's key.

## ADR 0009

**Settings resolve in layers (defaults, global, preset, batch), and each batch stores the result.** Changing a setting
later never changes what an earlier batch says it ran with. Accounts are named by a label you give them, because an
instance id can mean another account on another host.

## ADR 0010

**A UI theme is a set of tokens under `data-theme`.** Page CSS takes colours and fonts only from the tokens and sits in
`@layer base`, so a theme rule wins whatever the load order. The smallest text is 12 px.

## ADR 0011

**The capture worker is a separate process that uses the server's API.** It has no database and no signing key. It loads
a piece through a signed link, takes stills, a thumbnail and a contact sheet, and uploads them. Its browser blocks every
other request and resolves no other host name.

## ADR 0012

**Sign-in is on whenever the app listens outside loopback.** Tokens have a kind (browser, runner or capture worker) and
open only the routes of that kind; the database holds their hashes. A route without a declared kind needs a signed-in
browser. While sign-in is off, requests with proxy headers or another host name are refused, which catches most
forgotten reverse proxies. A proxy that sends neither is not detected; `ARTSCII_AUTH=on` covers that case.

## ADR 0013

**The runner can run inside the server or as its own process on a T3 host.** Both use one loop. The separate process
polls the server with a token, and the server takes the host from that token, never from the request.

## ADR 0014

**Every automated check has an id and a version, and results are only added.** A change that could give another verdict
bumps the version, so old and new results are never mixed. The checks help a scorer; they are not proof against a piece
built to fool them.

## ADR 0015

**Input checks get a run of their own.** Pointer input and the media file go in through the browser's DevTools protocol,
so the piece cannot rewrite the code that tests it. The media file is a scene drawn by this repo's code, which lets the
check compare the piece with a known picture.

## ADR 0016

**A clip is recorded from Chromium's screencast in real time and encoded by ffmpeg**, on request only. Clips are stored
next to the output; "Add to exports" copies one under a readable name.

## ADR 0017

**Every ffmpeg run is bounded** in input length, output frames, memory and time, and a GIF is made in two passes. A
one-pass palette graph with an endless input once used 17 GiB of memory.

## ADR 0018

**The `interaction` check compares rest and input within one run.** Windows with and without pointer input alternate, and
their differences are compared by rank. Two separate runs of a moving piece differ too much to tell.

## ADR 0019

**An AI judge gets a frozen brief and staged files, and answers in fenced JSON.** The output's source is a file marked as
untrusted, with signatures of the maker removed, and is never pasted into the prompt. Each file comes through a link
that is valid for that one job.

## ADR 0020

**Two Docker images on one pinned Node base, both without root.** The app image serves the built UI. The capture image
keeps Chromium's own sandbox on, which needs a seccomp profile with two extra calls; that is better than running without
syscall filtering. The app's service is never named `app`, because Chromium treats that as the `.app` domain and
switches to https.

## ADR 0021

**A target is one model at one reasoning effort.** Two efforts of the same model are two columns in the results, never one
mean. Every run stores the options it was sent with.

## ADR 0022

**The network rules of a container stack.** App ports are published on loopback only, and the capture container sits on
an internal network without a route out. A backup is a `VACUUM INTO` snapshot, because copying a live WAL database gives
a torn file. The private deployment itself is not in this repo.

## ADR 0023

**"Start anyway" lets one queued run past the limit gate, once.** It passes the states "no new runs" and "stale reading",
never the last reserve, and is recorded with the run.

## ADR 0024

**An account can be marked "not used"**, which keeps it out of new launches and judge panels on every host.

## ADR 0025

**Solid colour behind the characters is an option per run.** Only preambles that have the rule compose it, and the run
stores the choice, because it changes what a piece may look like.

## ADR 0026

**Each T3 turn records a fingerprint of the host's agent configuration**: names and hashes of instruction files and
skills, never their content. Those files change how an agent behaves, so they are part of what was measured. Project
files, plugins and server-side settings are not covered.

## ADR 0027

**The page goes fullscreen, not the piece.** With the permission, a piece could take the screen again after Esc and draw
a fake browser bar.

## ADR 0028

**An answer that arrives after the timeout is collected for two more hours** and counts, with a mark. The runner only
reads the thread and collects nothing if someone used it in between.

## ADR 0029

**A T3 turn that waits on a background task is not over.** T3 continues it with new runs, which belong to the same turn.
