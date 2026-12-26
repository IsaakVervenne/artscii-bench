# Example pieces

Four pieces to look at and score before you have any outputs of your own. `npm run demo` adds them to a data folder of
their own, `data/demo`, through the same route as "New manual run", so they never mix with your results.

| File | Prompt | |
|---|---|---|
| `tulip-bloom/spring-bed.html` | `tulip-bloom@v1` | shaded petals, 12-second loop |
| `tulip-bloom/paper-cuts.html` | `tulip-bloom@v1` | the same task as flat shapes made of words |
| `koi-pond/still-water.html` | `koi-pond@v1` | move the pointer, click to feed the fish |
| `owl-at-dusk/last-light.html` | `owl-at-dusk@v1` | a still piece; the owl blinks now and then |

They were written while building this repo, by an AI coding agent that knew the prompts, and corrected after looking at
the result. That makes them examples, not benchmark runs: no model is ranked by them. They are MIT-licensed like the
rest of the repo.

`examples.json` lists what the demo loads. A piece must follow the rules of its prompt's preamble in
[`prompts/preambles/`](../prompts/preambles/): one file, no network, drawn with text characters.
