import { describe, expect, it } from 'vitest';
import { runPayload } from '../jobs/test-helpers.ts';
import { createFakeClock } from '../jobs/fake-clock.ts';
import { createFakeAdapter } from './fake-adapter.ts';

describe('FakeAdapter', () => {
  it('reports several hosts with Claude, Antigravity and custom-endpoint instances', async () => {
    const fake = createFakeAdapter();
    const notebook = await fake.capabilities('notebook');
    const byId = new Map(notebook.map((c) => [c.providerInstanceId, c]));

    expect(byId.get('claudeAgent')).toMatchObject({
      harness: 'claudeAgent',
      authKind: 'subscription',
    });
    expect(byId.get('claudeAgent')!.models.every((m) => m.family === 'claude')).toBe(true);
    expect(byId.get('antigravity')!.options.map((o) => o.id)).toEqual(['thought_level']);
    expect(new Set(byId.get('antigravity')!.models.map((m) => m.family))).toEqual(
      new Set(['gemini', 'claude', 'gpt-oss']),
    );
    const deepseek = byId.get('claudeAgent_deepseek')!;
    expect(deepseek.authKind).toBe('custom-endpoint');
    expect(deepseek.models).toEqual([
      { slug: 'deepseek-flash', family: 'deepseek', isDefault: true },
    ]);
    expect(deepseek.refusedModels.map((m) => m.slug)).toContain('claude-opus-5-5');
    expect(notebook.every((c) => c.hostId === 'notebook')).toBe(true);
    expect((await fake.capabilities('studio')).length).toBeGreaterThan(0);
  });

  it('lets one instance id mean different accounts on different hosts', async () => {
    const fake = createFakeAdapter();
    const onNotebook = (await fake.capabilities('notebook')).find(
      (c) => c.providerInstanceId === 'claudeAgent',
    )!;
    const onDeepseek = (await fake.capabilities('rack')).find(
      (c) => c.providerInstanceId === 'claudeAgent',
    )!;
    expect(onNotebook.authKind).toBe('subscription');
    expect(onDeepseek.authKind).toBe('custom-endpoint');
    expect(onDeepseek.models.map((m) => m.family)).toEqual(['deepseek']);
  });

  it('reports health, an offline host and limits with and without windows', async () => {
    const fake = createFakeAdapter();
    expect(await fake.health('notebook')).toMatchObject({
      ok: true,
      t3Version: expect.any(String),
    });
    expect(await fake.health('rack')).toMatchObject({
      ok: false,
      problem: expect.any(String),
    });
    expect(await fake.health('nowhere')).toMatchObject({ ok: false });
    const limits = await fake.limits('notebook');
    expect(limits.some((l) => l.fiveHour !== null)).toBe(true);
    expect(limits.some((l) => l.unavailable === 'unsupported')).toBe(true);
    await expect(fake.limits('nowhere')).rejects.toThrow(/knows no host/);
  });

  it('answers with canned HTML only after the configured delay', async () => {
    const clock = createFakeClock();
    const fake = createFakeAdapter({ delayMs: 10_000, now: clock.now });
    const handle = await fake.start({ jobId: 'job-1', ...runPayload() });

    expect((await fake.status(handle)).state).toBe('running');
    clock.advance(9_999);
    expect((await fake.status(handle)).state).toBe('running');
    clock.advance(1);
    expect(await fake.status(handle)).toEqual({
      state: 'done',
      t3Status: 'completed',
      error: null,
    });

    const collected = await fake.collect(handle, handle.turn);
    expect(collected).toMatchObject({
      ok: true,
      extraction: 'file',
      reportedModel: 'claude-opus-5-5',
    });
    if (collected.ok) {
      expect(collected.html.startsWith('<!DOCTYPE html>')).toBe(true);
      expect(collected.html).not.toMatch(/https?:\/\//);
    }
  });

  it('runs a follow-up as a new turn with its own delay', async () => {
    const clock = createFakeClock();
    const fake = createFakeAdapter({ delayMs: 1000, now: clock.now });
    const handle = await fake.start({ jobId: 'job-1', ...runPayload() });
    clock.advance(1000);
    const turn = await fake.followUp(handle, 'Make it bluer.');
    expect(turn.ordinal).toBe(1);
    expect((await fake.status(handle)).state).toBe('running');
    clock.advance(1000);
    expect((await fake.status(handle)).state).toBe('done');
    expect((await fake.find({ jobId: 'job-1', ...runPayload() }))?.turn.ordinal).toBe(1);
  });
});
