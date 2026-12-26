import { stat } from 'node:fs/promises';
import { isOutputId } from '@artscii/shared/render';
import type { Db } from '../db/database.ts';
import type { OutputResolver } from '../render/resolver.ts';
import { resolveOutputPath } from './storage.ts';

/** Looks an output id up in the `output` table and serves its `index.html` from DATA_DIR. */
export function createStoredOutputResolver(db: Db, dataDir: string): OutputResolver {
  const find = db.prepare<[string], { path: string }>('SELECT path FROM output WHERE id = ?');
  return {
    async resolve(outputId) {
      if (!isOutputId(outputId)) return null;
      const row = find.get(outputId);
      if (!row) return null;
      const file = resolveOutputPath(dataDir, row.path);
      if (!file) return null;
      try {
        return (await stat(file)).isFile() ? file : null;
      } catch {
        return null;
      }
    },
  };
}
