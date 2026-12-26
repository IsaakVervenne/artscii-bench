import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  PREAMBLES_DIR,
  PROMPTS_PATH,
  composeQuerySchema,
  versionLabel,
  versionPath,
  type ComposedPrompt,
  type PromptChecks,
  type PromptParams,
  type PromptSummary,
  type PromptVersionDetail,
  type Tier,
} from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import { composePrompt } from './compose.ts';
import { parsePreamble } from './files.ts';

export interface PromptRoutesOptions {
  db: Db;
}

interface VersionRow {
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

const VERSION_SELECT = `
  SELECT p.slug, p.tier, v.version, v.title, pr.version AS preamble_version, pr.source AS preamble_source,
         v.body, v.params_json, v.checks_json, v.sha256, v.released_at
  FROM prompt_version v
  JOIN prompt p ON p.id = v.prompt_id
  JOIN preamble pr ON pr.id = v.preamble_id`;

function summary(row: VersionRow) {
  const preamble = parsePreamble(
    versionPath(PREAMBLES_DIR, row.preamble_version),
    row.preamble_source,
  );
  return {
    version: row.version,
    label: versionLabel(row.slug, row.version),
    title: row.title,
    preambleVersion: row.preamble_version,
    solidBackingOption: preamble.lines.solidBacking !== undefined,
    sha256: row.sha256,
    releasedAt: row.released_at,
  };
}

function notFound(reply: FastifyReply, slug: string, version: string) {
  return reply.code(404).send({
    error: `No released prompt version ${slug}@v${version}. GET ${PROMPTS_PATH} lists the released ones.`,
  });
}

/** Read-only prompt API over the imported rows; the files are only read by the import. */
export function promptRoutes(app: FastifyInstance, { db }: PromptRoutesOptions): void {
  const all = db.prepare<[], VersionRow>(`${VERSION_SELECT} ORDER BY p.slug, v.version`);
  const one = db.prepare<[string, number], VersionRow>(
    `${VERSION_SELECT} WHERE p.slug = ? AND v.version = ?`,
  );

  const findVersion = (slug: string, version: string): VersionRow | undefined => {
    if (!/^[1-9]\d*$/.test(version)) return undefined;
    return one.get(slug, Number(version));
  };

  app.get(PROMPTS_PATH, async (): Promise<PromptSummary[]> => {
    const bySlug = new Map<string, PromptSummary>();
    for (const row of all.all()) {
      let prompt = bySlug.get(row.slug);
      if (!prompt) {
        prompt = { slug: row.slug, tier: row.tier, versions: [] };
        bySlug.set(row.slug, prompt);
      }
      prompt.versions.push(summary(row));
    }
    return [...bySlug.values()];
  });

  app.get<{ Params: { slug: string; version: string } }>(
    `${PROMPTS_PATH}/:slug/versions/:version`,
    async (req, reply): Promise<PromptVersionDetail | undefined> => {
      const row = findVersion(req.params.slug, req.params.version);
      if (!row) return notFound(reply, req.params.slug, req.params.version);
      return {
        ...summary(row),
        slug: row.slug,
        tier: row.tier,
        body: row.body,
        params: JSON.parse(row.params_json) as PromptParams,
        checks: JSON.parse(row.checks_json) as PromptChecks,
      };
    },
  );

  app.get<{ Params: { slug: string; version: string }; Querystring: Record<string, string> }>(
    `${PROMPTS_PATH}/:slug/versions/:version/composed`,
    async (req, reply): Promise<ComposedPrompt | undefined> => {
      const flags = composeQuerySchema.safeParse(req.query);
      if (!flags.success) {
        return reply.code(400).send({
          error:
            'Use mode=agentic or mode=one-shot, and web and subagents set to true or false. ' +
            flags.error.issues
              .map((i) => `${i.path.join('.') || 'query'}: ${i.message}`)
              .join('; '),
        });
      }
      const row = findVersion(req.params.slug, req.params.version);
      if (!row) return notFound(reply, req.params.slug, req.params.version);
      const preamble = parsePreamble(
        versionPath(PREAMBLES_DIR, row.preamble_version),
        row.preamble_source,
      );
      return composePrompt({
        preamble,
        prompt: { slug: row.slug, version: row.version, body: row.body },
        flags: flags.data,
      });
    },
  );
}
