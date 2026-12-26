import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PROMPTS_PATH,
  type ComposedPrompt,
  type PromptSummary,
  type PromptVersionDetail,
} from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { readLock, sha256 } from './files.ts';
import { importPrompts } from './import.ts';
import { promptRoutes } from './routes.ts';

describe('prompt routes', () => {
  let db: Db;
  let app: FastifyInstance;
  beforeAll(() => {
    db = new Database(':memory:');
    runMigrations(db);
    importPrompts(db);
    app = Fastify();
    promptRoutes(app, { db });
  });
  afterAll(async () => {
    await app.close();
    db.close();
  });

  it('lists prompts with their released versions', async () => {
    const res = await app.inject({ method: 'GET', url: PROMPTS_PATH });
    expect(res.statusCode).toBe(200);
    const list = res.json<PromptSummary[]>();
    expect(list.map((p) => [p.slug, p.tier])).toEqual(
      expect.arrayContaining([
        ['koi-pond', 'interactive'],
        ['owl-at-dusk', 'static'],
        ['tulip-bloom', 'animated'],
      ]),
    );
    const tulip = list.find((p) => p.slug === 'tulip-bloom')!;
    expect(tulip.versions[0]).toMatchObject({
      version: 1,
      label: 'tulip-bloom@v1',
      preambleVersion: 1,
    });
  });

  it('returns one version with body, params and checks', async () => {
    const res = await app.inject({ method: 'GET', url: `${PROMPTS_PATH}/koi-pond/versions/1` });
    expect(res.statusCode).toBe(200);
    const v = res.json<PromptVersionDetail>();
    expect(v.slug).toBe('koi-pond');
    expect(v.checks).toMatchObject({ interaction: 'required' });
    expect(v.params.size_limit_kb).toBe(150);
    expect(v.body).toContain('koi');
  });

  it('composes with the default flags: agentic, web allowed, no subagents', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `${PROMPTS_PATH}/tulip-bloom/versions/1/composed`,
    });
    expect(res.statusCode).toBe(200);
    const c = res.json<ComposedPrompt>();
    expect(c).toMatchObject({ mode: 'agentic', webAllowed: true, subagentsAllowed: false });
    expect(c.text).toContain('You may search the web');
    expect(c.text).toContain('Do not start subagents.');
    expect(c.sha256).toBe(sha256(c.text));
    // Composed from the database rows, it must be the text the lock froze.
    expect(c.sha256).toBe(
      readLock().prompts['tulip-bloom@v1']!.composed['agentic/web-on/subagents-off'],
    );
  });

  it('forces web search off in one-shot mode', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `${PROMPTS_PATH}/tulip-bloom/versions/1/composed?mode=one-shot&web=true&subagents=true`,
    });
    const c = res.json<ComposedPrompt>();
    expect(c.webAllowed).toBe(false);
    expect(c.subagentsAllowed).toBe(false);
    expect(c.sha256).toBe(readLock().prompts['tulip-bloom@v1']!.composed['one-shot']);
    expect(c.text).toContain('Do not search the web.');
    expect(c.text).not.toContain('You may search the web');
  });

  it('composes a v2 prompt with the solid-backing flag, and lists which versions have it', async () => {
    const list = (await app.inject({ method: 'GET', url: PROMPTS_PATH })).json<PromptSummary[]>();
    const versions = list.flatMap((p) => p.versions);
    expect(versions.find((v) => v.label === 'owl-awakens@v1')?.solidBackingOption).toBe(true);
    expect(versions.find((v) => v.label === 'owl-at-dusk@v1')?.solidBackingOption).toBe(false);

    const locked = readLock().prompts['owl-awakens@v1']!.composed;
    const off = (
      await app.inject({
        method: 'GET',
        url: `${PROMPTS_PATH}/owl-awakens/versions/1/composed?mode=one-shot`,
      })
    ).json<ComposedPrompt>();
    expect(off.solidBackingAllowed).toBe(false);
    expect(off.sha256).toBe(locked['one-shot/solid-backing-off']);
    const on = (
      await app.inject({
        method: 'GET',
        url: `${PROMPTS_PATH}/owl-awakens/versions/1/composed?web=false&solidBacking=true`,
      })
    ).json<ComposedPrompt>();
    expect(on.solidBackingAllowed).toBe(true);
    expect(on.sha256).toBe(locked['agentic/web-off/subagents-off/solid-backing-on']);

    // A v1 prompt has no such rule: the flag changes nothing and is recorded as null.
    const v1 = (
      await app.inject({
        method: 'GET',
        url: `${PROMPTS_PATH}/tulip-bloom/versions/1/composed?solidBacking=true`,
      })
    ).json<ComposedPrompt>();
    expect(v1.solidBackingAllowed).toBeNull();
    expect(v1.sha256).toBe(
      readLock().prompts['tulip-bloom@v1']!.composed['agentic/web-on/subagents-off'],
    );
  });

  it('answers 400 for a bad flag and 404 for an unknown version, with what to do', async () => {
    const bad = await app.inject({
      method: 'GET',
      url: `${PROMPTS_PATH}/tulip-bloom/versions/1/composed?mode=fast`,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: string }>().error).toMatch(/mode=agentic or mode=one-shot/);

    for (const url of [
      `${PROMPTS_PATH}/tulip-bloom/versions/9`,
      `${PROMPTS_PATH}/tulip-bloom/versions/abc`,
      `${PROMPTS_PATH}/nope/versions/1/composed`,
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.json<{ error: string }>().error).toContain(PROMPTS_PATH);
    }
  });
});
