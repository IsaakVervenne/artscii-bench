import type { FastifyInstance } from 'fastify';
import {
  PREAMBLES_DIR,
  composeQuerySchema,
  parseVersionLabel,
  versionLabel,
  versionPath,
  type Mode,
  type PromptChecks,
  type PromptParams,
  type Tier,
} from '@artscii/shared/prompts';
import {
  PROMPT_LIBRARY_PATH,
  emptyRunsByMode,
  type LibraryVariant,
  type LibraryVersion,
  type LibraryVersionDetail,
} from '@artscii/shared/prompt-library';
import type { ApiError } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { countedRun } from '../runs/counted.ts';
import { composePrompt, composeVariants } from './compose.ts';
import { parsePreamble } from './files.ts';

export interface PromptLibraryRoutesOptions {
  db: Db;
}

interface VersionRow {
  id: string;
  slug: string;
  tier: Tier;
  version: number;
  title: string;
  preamble_version: number;
  preamble_source: string;
  body: string;
  params_json: string;
  checks_json: string;
  sha256: string;
  released_at: string;
}

// Only imported rows: the import skips every file without a lock entry, so a draft never reaches this page.
const VERSION_SELECT = `
  SELECT v.id, p.slug, p.tier, v.version, v.title, pr.version AS preamble_version, pr.source AS preamble_source,
         v.body, v.params_json, v.checks_json, v.sha256, v.released_at
  FROM prompt_version v
  JOIN prompt p ON p.id = v.prompt_id
  JOIN preamble pr ON pr.id = v.preamble_id`;

// The runs the results page counts (results/queries.ts): finished, generate (a judge run carries the judged output's
// prompt version) and counted. A queued or failed run would make a count whose results link shows nothing.
const COUNTED_GENERATE = `r.status = 'done' AND r.purpose = 'generate' AND ${countedRun('r')}`;

function version(row: VersionRow): LibraryVersion {
  return {
    label: versionLabel(row.slug, row.version),
    slug: row.slug,
    version: row.version,
    title: row.title,
    tier: row.tier,
    preambleVersion: row.preamble_version,
    sha256: row.sha256,
    releasedAt: row.released_at,
    runs: emptyRunsByMode(),
  };
}

/** Read-only, for the Prompts page. `ui` auth, like every route that declares none (ADR 0012). */
export function promptLibraryRoutes(
  app: FastifyInstance,
  { db }: PromptLibraryRoutesOptions,
): void {
  const all = db.prepare<[], VersionRow>(`${VERSION_SELECT} ORDER BY p.slug, v.version DESC`);
  const one = db.prepare<[string, number], VersionRow>(
    `${VERSION_SELECT} WHERE p.slug = ? AND v.version = ?`,
  );
  const runsByMode = db.prepare<[], { versionId: string; mode: Mode; n: number }>(
    `SELECT r.prompt_version_id AS versionId, r.mode, COUNT(*) AS n
     FROM run r
     WHERE ${COUNTED_GENERATE}
     GROUP BY r.prompt_version_id, r.mode`,
  );
  const runsByHash = db.prepare<[string], { mode: Mode; sha: string; n: number }>(
    `SELECT r.mode, r.composed_sha256 AS sha, COUNT(*) AS n
     FROM run r
     WHERE r.prompt_version_id = ? AND ${COUNTED_GENERATE}
     GROUP BY r.mode, r.composed_sha256`,
  );

  app.get(PROMPT_LIBRARY_PATH, async (): Promise<LibraryVersion[]> => {
    const versions = all.all().map((row) => ({ id: row.id, entry: version(row) }));
    const byId = new Map(versions.map((v) => [v.id, v.entry]));
    for (const { versionId, mode, n } of runsByMode.all()) {
      const entry = byId.get(versionId);
      if (entry) entry.runs[mode] = n;
    }
    return versions.map((v) => v.entry);
  });

  app.get<{ Params: { label: string } }>(
    `${PROMPT_LIBRARY_PATH}/:label`,
    async (req, reply): Promise<LibraryVersionDetail | ApiError> => {
      const parsed = parseVersionLabel(req.params.label);
      const row = parsed ? one.get(parsed.slug, parsed.version) : undefined;
      if (!row) {
        return reply.code(404).send({
          error: `No released prompt version ${req.params.label}. The Prompts page lists the released ones.`,
        });
      }
      const preamble = parsePreamble(
        versionPath(PREAMBLES_DIR, row.preamble_version),
        row.preamble_source,
      );
      const prompt = { slug: row.slug, version: row.version, body: row.body };
      const defaultSha = composePrompt({
        preamble,
        prompt,
        flags: composeQuerySchema.parse({}),
      }).sha256;

      const entry = version(row);
      // Keyed by mode too: a run's hash only counts for a variant of its own mode.
      const counts = new Map<string, number>();
      for (const { mode, sha, n } of runsByHash.all(row.id)) {
        entry.runs[mode] += n;
        counts.set(`${mode} ${sha}`, (counts.get(`${mode} ${sha}`) ?? 0) + n);
      }

      const variants: LibraryVariant[] = Object.entries(composeVariants(preamble, prompt)).map(
        ([key, composed]) => ({
          key,
          mode: composed.mode,
          text: composed.text,
          sha256: composed.sha256,
          runs: 0,
          isDefault: composed.sha256 === defaultSha,
        }),
      );
      // Two variants can compose the same text (they do not today); the runs go to the first, so none is counted twice.
      for (const variant of variants) {
        const id = `${variant.mode} ${variant.sha256}`;
        variant.runs = counts.get(id) ?? 0;
        counts.delete(id);
      }
      const unmatchedRuns = [...counts.values()].reduce((sum, n) => sum + n, 0);

      return {
        ...entry,
        params: JSON.parse(row.params_json) as PromptParams,
        checks: JSON.parse(row.checks_json) as PromptChecks,
        variants,
        unmatchedRuns,
      };
    },
  );
}
