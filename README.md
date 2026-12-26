# ArtSCII

ArtSCII is a local web app for comparing how well AI models make animated ASCII art. Every model gets the same prompt and
answers with one HTML file. You look at the results side by side in a sandbox, score them without seeing which model made
them, and compare the scores.

![Five tulips made of coloured characters grow out of the soil, open, sway and sink back](docs/media/spring-bed.gif)

*[`spring-bed.html`](examples/tulip-bloom/spring-bed.html), one of the example pieces, recorded with ArtSCII's own GIF
export.*

It is for people who want to judge models on something visual and open-ended with their own eyes, and for people who like
art made with code. You need no account and no API key: copy a prompt into any model you have, and add the answer by hand.

## Try it

You need [Node.js](https://nodejs.org) 24 (24.9 or later) and git.

```sh
git clone https://github.com/IsaakVervenne/artscii-bench.git
cd artscii-bench
npm ci
npm run demo
```

Open <http://localhost:5173>. The demo starts with four example pieces: tick the two tulips under **Runs** and compare
them, or go to **Score blind**. The app starts in a plain theme; the screenshots here use **Control panel**, from the
theme menu. Press Ctrl+C to stop.

For thumbnails, automated checks and GIF or MP4 export, install the browser that records the pieces, once:

```sh
npx playwright-core install chromium-headless-shell
```

On Linux, add `--with-deps` if it reports missing system libraries. Without this browser everything else works, and the
terminal repeats a message that the capture worker cannot start it.

![Two tulip pieces next to each other, each in its own frame](docs/media/compare.png)

## Compare your own models

`npm run demo` keeps its data in `data/demo`. For your own runs, start the app with `npm run dev`, which uses `data/`.

1. Open **New manual run** and choose a prompt. The page shows the full text.
2. Copy it into any model: a chat, an API playground, a coding agent.
3. Paste the answer back, or upload the HTML file, and fill in the model's name.
4. Repeat for other models, then open **Score blind**. Outputs come in a mixed order without a name. The rubric asks for
   1 to 5 on criteria such as fidelity to the prompt, use of characters, visual appeal and motion.
5. **Results** shows the mean score per prompt and model. Each bar links to its outputs.

![The scoring page: the piece on the left, the rubric on the right, no model name](docs/media/score-blind.png)

There are five prompts, from a still owl to a koi pond that follows the pointer. **Prompts** in the app lists them, and
[`prompts/README.md`](prompts/README.md) explains how to add your own.

ArtSCII can also send prompts to models by itself, through [T3 Code](https://t3.codes). That part is optional, spends your
own usage limits and depends on commands that may change. [docs/t3-runner.md](docs/t3-runner.md) explains it. The
**Launch** and **Run board** pages need it.

## Model output is untrusted code

A piece is a program written by a model. ArtSCII serves it from a separate origin, under a policy that
blocks the network, inside a sandboxed frame without access to the app. Tests load a deliberately hostile page in a real
browser to check this. [SECURITY.md](SECURITY.md) describes the layers and what a piece can still do.

## Settings

The defaults work for one person on one computer. To change something, copy `.env.example` to `.env`; every setting is
explained there. The ones you are most likely to need:

| Setting | Default | |
|---|---|---|
| `DATA_DIR` | `./data` | Database, outputs, captures and clips. Copy this folder, with the app stopped, to make a backup |
| `PORT`, `RENDER_PORT`, `UI_PORT` | 8787, 8788, 5173 | Change them if something else uses these ports |
| `HOST` | `127.0.0.1` | Any other address switches sign-in on and needs https. Read `.env.example` first |

Repeats, timeouts, judges and usage limits are on the **Settings** page of the app.
[`deploy/docker/`](deploy/docker/README.md) has a container setup.

## Limits

- **Taste is subjective.** The scores are your opinion, given in a careful way. A few outputs per model say little about
  the difference between two models.
- **The prompts are public**, so a model released later may have seen them. They were private until this repository
  became public (its first commit is from 26 December 2026). Compare models within one prompt version, and write your own
  prompt if you need one that no model has seen.
- **Blind means that the page hides the model.** You may still recognise a model's style.
- **The checks are aids.** They measure things such as frame rate, motion and network use, and a piece built to fool them
  can.
- **It is a personal tool.** There is no hosted version, voting between strangers or leaderboard. A judge panel of models
  and an arena mode have been designed but not built.

## Tested on

The full test suite, browser tests included, runs on Debian 13 with Node 24, and so do the steps above and the container
setup. CI has jobs for Ubuntu and Windows. macOS has not been tried.

## Other tools

I looked for existing tools in December 2026. One of these may suit you better:

- [Intelligence](https://intelligence.ai), formerly Design Arena, is a public site where many people vote blind between models, with ASCII art
  as one of the categories. Use it to see what other people prefer, without running anything.
- [Komparator](https://github.com/riffi/komparator) is a smaller local app for collecting HTML answers and rating them in
  pairs, with any prompt. It has a [version to try online](https://llm-komparator.vercel.app/).

ArtSCII differs in its fixed prompt versions, blind scoring with a rubric, the separate origin for untrusted pieces, and
clip export.

## How it was built

I built ArtSCII with AI coding agents, mainly Claude. I decided what to build, made the design choices and reviewed the
result; the agents wrote most of the code, tests and text. The example pieces were written by an agent too.
Development happens in a private repository, and this one is an export of it.
[docs/decisions.md](docs/decisions.md) explains the main design choices, and [AGENTS.md](AGENTS.md) the layout of the code.

Bugs and ideas are welcome as issues; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE) © Isaak Vervenne. [THIRD_PARTY.md](THIRD_PARTY.md) lists the parts with another licence.
