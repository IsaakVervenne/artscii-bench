import { fileURLToPath } from 'node:url';
import { createMapResolver, type OutputResolver } from './resolver.ts';

const fixture = (relative: string): string =>
  fileURLToPath(new URL(`../../test/fixtures/${relative}`, import.meta.url));

/** Checked-in pages for the renderer's tests. The server itself serves stored outputs only. */
export const FIXTURE_OUTPUTS = {
  'fixture-wave': fixture('render/wave.html'),
  'fixture-hostile': fixture('hostile/hostile.html'),
} as const;

export type FixtureOutputId = keyof typeof FIXTURE_OUTPUTS;

/** A resolver for tests that serves only the fixtures above, never a path derived from the request. */
export function createFixtureResolver(): OutputResolver {
  return createMapResolver(FIXTURE_OUTPUTS);
}
