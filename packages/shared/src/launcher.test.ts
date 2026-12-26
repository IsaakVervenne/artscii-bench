import { describe, expect, it } from 'vitest';
import { runJobPayloadSchema, runThreadTitle } from './launcher.ts';

describe('launcher', () => {
  it('titles a run thread the way find looks for it', () => {
    expect(runThreadTitle('01JABC', 'tulip-bloom', 2)).toBe('ArtSCII 01JABC tulip-bloom@v2');
  });

  it('accepts a run payload without a thread and refuses unknown fields', () => {
    const payload = {
      runId: 'r',
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'm',
      target: {
        providerInstanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: { thought_level: 'high' },
      },
      threadId: null,
      threadLink: null,
    };
    expect(runJobPayloadSchema.parse(payload)).toEqual(payload);
    expect(runJobPayloadSchema.safeParse({ ...payload, cancel: true }).success).toBe(false);
    expect(runJobPayloadSchema.safeParse({ ...payload, threadId: undefined }).success).toBe(false);
  });
});
