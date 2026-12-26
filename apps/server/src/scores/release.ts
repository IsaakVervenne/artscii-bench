// `npm run rubrics:release -- v<N>`: freezes one rubric version in rubrics/lock.json (ADR 0006).
import { releaseRubric } from './lock.ts';

const [label, ...rest] = process.argv.slice(2);
if (!label || rest.length > 0) {
  console.error('Usage: npm run rubrics:release -- v<N>, e.g. `npm run rubrics:release -- v2`.');
  process.exit(1);
}
try {
  const result = releaseRubric(label);
  console.log(
    `Released rubric ${result.label} (rubrics/${result.key}, sha256 ${result.sha256}, ${result.releasedAt}). ` +
      'Commit the file and rubrics/lock.json together.',
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
