import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isOutputId } from '@artscii/shared/render';

/**
 * Maps an output id to the absolute path of its `index.html`. The server uses the `output` table
 * (`outputs/resolver.ts`); the resolvers below serve tests.
 */
export interface OutputResolver {
  resolve(outputId: string): Promise<string | null>;
}

/**
 * Maps a scoring handle of one session to its output id (ADR 0008). The server's implementation is
 * `createScoringHandles` in `scores/handles.ts`; the render listener only needs this side of it.
 */
export interface HandleResolver {
  resolve(seed: string, handle: string): string | undefined;
}

export function createMapResolver(files: Readonly<Record<string, string>>): OutputResolver {
  return {
    async resolve(outputId) {
      return Object.hasOwn(files, outputId) ? (files[outputId] ?? null) : null;
    },
  };
}

/** Serves `<dir>/<id>.html`. The id pattern has no dots or slashes, so it cannot leave `dir`. */
export function createDirectoryResolver(dir: string): OutputResolver {
  return {
    async resolve(outputId) {
      if (!isOutputId(outputId)) return null;
      const file = path.join(dir, `${outputId}.html`);
      try {
        return (await stat(file)).isFile() ? file : null;
      } catch {
        return null;
      }
    },
  };
}
