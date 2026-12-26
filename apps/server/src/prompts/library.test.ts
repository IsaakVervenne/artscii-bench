import { writeFileSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROMPT_LIBRARY_PATH,
  promptLibraryVersionPath,
  type LibraryVersion,
  type LibraryVersionDetail,
} from '@artscii/shared/prompt-library';
import type { ComposeCombination, ComposedHashes, Mode } from '@artscii/shared/prompts';
import { MANUAL_HOST_ID } from '@artscii/shared/runs';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { readLock, sha256 } from './files.ts';
import { importPrompts } from './import.ts';
import { promptLibraryRoutes } from './library.ts';
import { copyPrompts, readText } from './test-helpers.ts';

const lock = readLock();

describe('prompt library routes', () => {
  let db: Db;
  let app: FastifyInstance;
  let fixture: ReturnType<typeof copyPrompts>;

  beforeEach(() => {
    fixture = copyPrompts();
    // A draft next to the released versions: the import skips it, so the page must never list it.
    const v1 = readText(path.join(fixture.dir, 'tulip-bloom', 'v1.md'));
    writeFileSync(
      path.join(fixture.dir, 'tulip-bloom', 'v2.md'),
      v1.replace('version: 1', 'version: 2'),
    );
    db = openMemoryDatabase();
    runMigrations(db);
    expect(importPrompts(db, fixture.dir).drafts).toEqual(['tulip-bloom/v2.md']);
    app = Fastify();
    promptLibraryRoutes(app, { db });
  });
  afterEach(async () => {
    await app.close();
    db.close();
    fixture.cleanup();
  });

  const list = async () => {
    const res = await app.inject({ method: 'GET', url: PROMPT_LIBRARY_PATH });
    expect(res.statusCode).toBe(200);
    return res.json<LibraryVersion[]>();
  };
  const detail = async (label: string) => {
    const res = await app.inject({ method: 'GET', url: promptLibraryVersionPath(label) });
    expect(res.statusCode).toBe(200);
    return res.json<LibraryVersionDetail>();
  };

  let runSeq = 0;
  function addRun(
    label: string,
    mode: Mode,
    composedSha: string,
    extra: { flagged?: boolean; purpose?: 'generate' | 'judge'; status?: string } = {},
  ) {
    const [slug, version] = label.split('@v');
    const pv = db
      .prepare<[string, number], { id: string }>(
        `SELECT v.id FROM prompt_version v JOIN prompt p ON p.id = v.prompt_id
         WHERE p.slug = ? AND v.version = ?`,
      )
      .get(slug!, Number(version))!;
    const at = '2026-12-03T10:00:00.000Z';
    const n = String(++runSeq).padStart(4, '0');
    db.prepare(
      `INSERT INTO target (id, host_id, model, family, label, created_at) VALUES (?, ?, ?, 'other', ?, ?)`,
    ).run(`T${n}`, MANUAL_HOST_ID, `m${n}`, `manual / m${n}`, at);
    db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
      `B${n}`,
      at,
    );
    db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                        composed_sha256, status, created_at, flagged_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    ).run(
      `R${n}`,
      `B${n}`,
      pv.id,
      `T${n}`,
      extra.purpose ?? 'generate',
      mode,
      composedSha,
      extra.status ?? 'done',
      at,
      extra.flagged ? at : null,
    );
  }

  it('lists every released version from the lock, and no draft', async () => {
    const versions = await list();
    expect(versions.map((v) => v.label).sort()).toEqual(Object.keys(lock.prompts).sort());
    expect(versions.map((v) => v.label)).not.toContain('tulip-bloom@v2');
    const tulip = versions.find((v) => v.label === 'tulip-bloom@v1')!;
    expect(tulip).toEqual({
      label: 'tulip-bloom@v1',
      slug: 'tulip-bloom',
      version: 1,
      title: 'Tulip bloom',
      tier: 'animated',
      preambleVersion: 1,
      sha256: lock.prompts['tulip-bloom@v1']!.sha256,
      releasedAt: lock.prompts['tulip-bloom@v1']!.releasedAt,
      runs: { agentic: 0, 'one-shot': 0 },
    });
  });

  it('has no version view for a draft, an unknown version or a malformed label', async () => {
    for (const label of ['tulip-bloom@v2', 'tulip-bloom@v9', 'tulip-bloom', 'Tulip@v1', '..@v1']) {
      const res = await app.inject({ method: 'GET', url: promptLibraryVersionPath(label) });
      expect(res.statusCode, label).toBe(404);
      expect(res.json<{ error: string }>().error).toMatch(/Prompts page lists the released ones/);
    }
  });

  it('shows every composed variant the lock holds, with the lock hash of its exact text', async () => {
    for (const [label, entry] of Object.entries(lock.prompts)) {
      const v = await detail(label);
      expect(v.variants.map((x) => x.key).sort()).toEqual(Object.keys(entry.composed).sort());
      for (const variant of v.variants) {
        expect(variant.sha256, `${label} ${variant.key}`).toBe(
          entry.composed[variant.key as keyof typeof entry.composed],
        );
        expect(sha256(variant.text)).toBe(variant.sha256);
        expect(variant.mode).toBe(variant.key.startsWith('one-shot') ? 'one-shot' : 'agentic');
      }
      // The run settings' defaults: agentic, web search on, subagents off, and on preamble v2 solid backing off.
      const solid = 'agentic/web-on/subagents-off/solid-backing-off' in entry.composed;
      expect(v.variants.filter((x) => x.isDefault).map((x) => x.key)).toEqual([
        solid ? 'agentic/web-on/subagents-off/solid-backing-off' : 'agentic/web-on/subagents-off',
      ]);
    }
    // A version on preamble v2 shows its ten variants, solid backing on and off.
    for (const label of ['owl-at-dusk@v2', 'owl-awakens@v1']) {
      const keys = (await detail(label)).variants.map((x) => x.key);
      expect(keys, label).toHaveLength(10);
      expect(keys, label).toContain('one-shot/solid-backing-on');
      expect(keys, label).toContain('one-shot/solid-backing-off');
    }
    const koi = await detail('koi-pond@v1');
    expect(koi.tier).toBe('interactive');
    expect(koi.checks).toMatchObject({ interaction: 'required' });
    expect(koi.params.size_limit_kb).toBe(150);
    const body = readText(path.join(fixture.dir, 'koi-pond', 'v1.md')).split('\n---\n')[1]!;
    for (const variant of koi.variants) expect(variant.text).toContain(body.trim());
  });

  it('counts finished counted generate runs per mode and per recorded hash, never a flagged, judge or unfinished run', async () => {
    // tulip-bloom@v1 is on preamble v1, so its entry holds the five keys without solid backing.
    const composed = lock.prompts['tulip-bloom@v1']!.composed as Required<
      Pick<ComposedHashes, ComposeCombination>
    >;
    addRun('tulip-bloom@v1', 'agentic', composed['agentic/web-off/subagents-off']);
    addRun('tulip-bloom@v1', 'agentic', composed['agentic/web-off/subagents-off']);
    addRun('tulip-bloom@v1', 'one-shot', composed['one-shot']);
    // A hash no variant composes: counted for the version, and reported as unmatched.
    addRun('tulip-bloom@v1', 'agentic', 'a'.repeat(64));
    // A one-shot hash recorded on an agentic run matches no agentic variant.
    addRun('tulip-bloom@v1', 'agentic', composed['one-shot']);
    addRun('tulip-bloom@v1', 'agentic', composed['agentic/web-off/subagents-off'], {
      flagged: true,
    });
    addRun('tulip-bloom@v1', 'agentic', composed['agentic/web-off/subagents-off'], {
      purpose: 'judge',
    });
    // Not finished: the results page has no output for it, so the count leaves it out too.
    addRun('tulip-bloom@v1', 'one-shot', composed['one-shot'], { status: 'queued' });
    addRun('tulip-bloom@v1', 'agentic', composed['agentic/web-off/subagents-off'], {
      status: 'failed',
    });
    addRun('owl-at-dusk@v1', 'one-shot', lock.prompts['owl-at-dusk@v1']!.composed['one-shot']!);

    const versions = await list();
    expect(versions.find((v) => v.label === 'tulip-bloom@v1')!.runs).toEqual({
      agentic: 4,
      'one-shot': 1,
    });
    expect(versions.find((v) => v.label === 'owl-at-dusk@v1')!.runs).toEqual({
      agentic: 0,
      'one-shot': 1,
    });
    expect(versions.find((v) => v.label === 'koi-pond@v1')!.runs).toEqual({
      agentic: 0,
      'one-shot': 0,
    });

    const tulip = await detail('tulip-bloom@v1');
    expect(tulip.runs).toEqual({ agentic: 4, 'one-shot': 1 });
    expect(Object.fromEntries(tulip.variants.map((v) => [v.key, v.runs]))).toEqual({
      ...Object.fromEntries(Object.keys(composed).map((key) => [key, 0])),
      'agentic/web-off/subagents-off': 2,
      'one-shot': 1,
    });
    expect(tulip.unmatchedRuns).toBe(2);
  });
});
