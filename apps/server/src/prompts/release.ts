// `npm run prompts:release -- <slug>@v<N>`: freezes one prompt version in prompts/lock.json (ADR 0003).
// A preamble that is not released yet is released together with it.
import { releaseVersion } from './lock.ts';

const [label, ...rest] = process.argv.slice(2);
if (!label || rest.length > 0) {
  console.error(
    'Usage: npm run prompts:release -- <slug>@v<N>, e.g. `npm run prompts:release -- tulip-bloom@v2`.',
  );
  process.exit(1);
}
try {
  const result = releaseVersion(label);
  if (result.preambleReleased) console.log(`Released prompts/${result.preambleReleased}.`);
  console.log(
    `Released ${result.label} (prompts/${result.key}, sha256 ${result.sha256}, ${result.releasedAt}). ` +
      'Commit the file and prompts/lock.json together.',
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
