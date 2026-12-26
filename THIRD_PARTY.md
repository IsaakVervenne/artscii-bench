# Third-party parts

The code, prompts, rubrics, example pieces and sample media in this repo are MIT-licensed (see [LICENSE](LICENSE)),
with two exceptions:

- `deploy/docker/chromium-seccomp.json` is Docker's default seccomp profile from
  [moby/profiles](https://github.com/moby/profiles) with `clone` and `unshare` allowed. The original is licensed under
  the [Apache License 2.0](LICENSES/Apache-2.0.txt).
- `runner/test/fixtures/statedb-schema.sql` holds four table definitions from
  [T3 Code](https://github.com/pingdotgg/t3code), under its [MIT licence](LICENSES/T3-Code-MIT.txt).

`npm ci` downloads the dependencies under their own licences. Most are MIT, ISC, BSD or Apache-2.0. These differ:

| Package | Licence | Note |
|---|---|---|
| `@ffmpeg-installer/*` | LGPL-2.1 (wrapper), GPL-3.0 (most ffmpeg binaries) | Run as a separate program for GIF and MP4 exports. An image or bundle you hand on with the binary in it must follow the GPL for that binary |
| `@fontsource/*` | SIL OFL 1.1 | Barlow Semi Condensed, IBM Plex Mono, IBM Plex Sans and Inter, used by two UI themes |
| `lightningcss` | MPL-2.0 | Build tool, unmodified |
| `caniuse-lite` | CC-BY-4.0 | Data for the build |
| `minimatch`, `@isaacs/nonrecursive-glob-match` | BlueOak-1.0.0 | Used by the linter |
| `robust-predicates` | Unlicense | Public domain |

Playwright downloads its own build of Chromium.
