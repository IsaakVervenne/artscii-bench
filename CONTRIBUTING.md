# Contributing

Bugs and ideas are welcome as [issues](https://github.com/IsaakVervenne/artscii-bench/issues). Pull requests are not
open for now: this repo is an export of a private one where the work happens, so a merged pull request would be lost
at the next export. A fix described in an issue, with a patch if you have one, does reach the code.

- **Bug:** say what you did, what happened and what you expected, with the Node version and operating system.
- **Security problem:** use the private route in [SECURITY.md](SECURITY.md), not an issue.
- **A piece of model output in an issue:** attach it as a `.html.txt` file and say that it is untrusted.
- **No tokens, `.env` values or `data/` folders** in an issue. The database holds your scores and account labels.

To work on a fork: `npm ci`, `npx playwright-core install chromium-headless-shell`, then `npm run check` runs lint,
typecheck, tests and the build. [AGENTS.md](AGENTS.md) has the layout and the rules that tests cannot all enforce.
