import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunJob, RunLauncher } from '@artscii/shared/launcher';
import { MANUAL_HOST_ID, type ManualRunRequest } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { migratedTestDb, runPayload } from '../jobs/test-helpers.ts';
import { importPrompts } from '../prompts/import.ts';
import { createManualAdapter } from '../runs/manual-adapter.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { createManualLauncher } from './manual-launcher.ts';

const DOC = '<!DOCTYPE html>\n<html><head><title>t</title></head><body>tulip</body></html>\n';

describe('ManualAdapter behind RunLauncher', () => {
  let db: Db;
  let cleanup: () => void;
  let launcher: RunLauncher;
  let request: Omit<ManualRunRequest, 'answer'>;
  let submit: (answer: string) => string;
  const jobFor = (runId: string): RunJob => ({
    jobId: 'none',
    ...runPayload({ runId, hostId: MANUAL_HOST_ID }),
  });

  beforeAll(() => {
    let dataDir: string;
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-manual-launcher-'));
    importPrompts(db);
    const flags = { mode: 'one-shot', webAllowed: false, subagentsAllowed: false } as const;
    const composed = composeFromRow(findPromptVersion(db, 'tulip-bloom', 1)!, flags);
    request = {
      slug: 'tulip-bloom',
      version: 1,
      ...flags,
      composedSha256: composed.sha256,
      model: 'some chat model',
      family: 'other',
      collectedVia: 'paste',
    };
    const adapter = createManualAdapter({ db, dataDir, maxOutputBytes: 4096 });
    submit = (answer) => adapter.submit({ ...request, answer }).runId;
    launcher = createManualLauncher({ db, dataDir });
  });
  afterAll(() => cleanup());

  it('reports the manual host as healthy, with no capabilities or limits', async () => {
    expect(await launcher.health(MANUAL_HOST_ID)).toMatchObject({ ok: true, t3Version: null });
    expect(await launcher.capabilities(MANUAL_HOST_ID)).toEqual([]);
    expect(await launcher.limits(MANUAL_HOST_ID)).toEqual([]);
    await expect(launcher.health('notebook')).rejects.toThrow(/only the "manual" host/);
  });

  it('refuses to start or follow up, and says where manual runs start', async () => {
    await expect(launcher.start(jobFor('x'))).rejects.toThrow(/New manual run/);
    const handle = await launcher.find(jobFor('missing'));
    expect(handle).toBeNull();
  });

  it('finds, reports and collects a submitted manual run', async () => {
    const runId = submit(`\`\`\`html\n${DOC}\`\`\``);
    const handle = (await launcher.find(jobFor(runId)))!;
    expect(handle).toMatchObject({ hostId: MANUAL_HOST_ID, runId, threadId: null });
    expect(await launcher.status(handle)).toEqual({ state: 'done', t3Status: null, error: null });
    expect(await launcher.collect(handle, handle.turn)).toEqual({
      ok: true,
      html: DOC,
      extraction: 'fenced',
      warnings: [],
      reportedModel: null,
    });
    await expect(launcher.followUp(handle, 'more')).rejects.toThrow(/no follow-ups/);
  });

  it('reports a failed manual run with its collection error', async () => {
    const runId = submit('Just prose, no HTML.');
    const handle = (await launcher.find(jobFor(runId)))!;
    expect(await launcher.status(handle)).toMatchObject({ state: 'failed', error: 'no-html' });
    expect(await launcher.collect(handle, handle.turn)).toMatchObject({
      ok: false,
      error: 'no-html',
    });
  });
});
