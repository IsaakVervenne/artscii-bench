import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JudgeJob, SignedJudgeInput } from '@artscii/shared/judges';
import { isPermanentLaunchError } from '../client/drive.ts';
import { prepareRunnerRoot, runFolder, type RunnerRoot } from '../t3cli/runner-root.ts';
import { JudgeStagingError, stageJudgeInputs } from './stage.ts';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const RUN = '01JRUN0000000000000000000J';

function input(name: string, body: string): SignedJudgeInput & { body: string } {
  return {
    name,
    sha256: sha256(body),
    bytes: Buffer.byteLength(body),
    url: `/api/runner/jobs/01JJOB/inputs/${name}?exp=1&sig=x`,
    body,
  };
}

function job(inputs: SignedJudgeInput[]): JudgeJob {
  return {
    jobId: '01JJOB',
    runId: RUN,
    hostId: 'notebook',
    outputId: '01JOUT',
    briefVersion: 1,
    message: 'brief',
    target: { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5', options: {} },
    timeoutMs: 600_000,
    inputs,
    threadId: null,
    threadLink: null,
  };
}

describe('judge input staging', () => {
  let dir: string;
  let root: RunnerRoot;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-stage-'));
    root = prepareRunnerRoot(path.join(dir, 'root'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes every input into the run folder after checking its hash, and skips one already there', async () => {
    const inputs = [input('still-01s.png', 'png-bytes'), input('source.untrusted.txt', '<html>')];
    const fetched: string[] = [];
    const server = {
      fetchJudgeInput: async (_jobId: string, i: SignedJudgeInput) => {
        fetched.push(i.name);
        return Buffer.from(inputs.find((x) => x.name === i.name)!.body);
      },
    };
    const folder = await stageJudgeInputs(server, root, job(inputs));
    expect(folder).toBe(runFolder(root, RUN));
    expect(readdirSync(folder).sort()).toEqual(['source.untrusted.txt', 'still-01s.png']);
    expect(readFileSync(path.join(folder, 'source.untrusted.txt'), 'utf8')).toBe('<html>');
    // A re-claimed job: the files are there with the right hash, so nothing is fetched again.
    await stageJudgeInputs(server, root, job(inputs));
    expect(fetched).toEqual(['still-01s.png', 'source.untrusted.txt']);
    // A file the agent changed is put back.
    writeFileSync(path.join(folder, 'still-01s.png'), 'changed');
    await stageJudgeInputs(server, root, job(inputs));
    expect(readFileSync(path.join(folder, 'still-01s.png'), 'utf8')).toBe('png-bytes');
  });

  it('refuses a file whose hash differs, for good, and writes nothing', async () => {
    const good = input('metrics.json', '{}');
    const server = { fetchJudgeInput: async () => Buffer.from('{"tampered":true}') };
    const err = await stageJudgeInputs(server, root, job([good])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JudgeStagingError);
    expect(isPermanentLaunchError(err)).toBe(true);
    expect(existsSync(path.join(runFolder(root, RUN), 'metrics.json'))).toBe(false);
  });

  it('refuses a name that is not a judge input, so nothing can be written outside the folder', async () => {
    const evil = { ...input('still-01s.png', 'x'), name: '../../config/mcp.json' };
    const server = { fetchJudgeInput: async () => Buffer.from('x') };
    await expect(stageJudgeInputs(server, root, job([evil]))).rejects.toThrow(/does not stage/);
  });

  it('fails for good on a refused input and retries on a server that does not answer', async () => {
    const i = input('still-01s.png', 'x');
    const refused = Object.assign(new Error('not valid for this job'), { status: 403 });
    const err = await stageJudgeInputs(
      { fetchJudgeInput: async () => Promise.reject(refused) },
      root,
      job([i]),
    ).catch((e: unknown) => e);
    expect(isPermanentLaunchError(err)).toBe(true);
    const down = new Error('connect ECONNREFUSED');
    const err2 = await stageJudgeInputs(
      { fetchJudgeInput: async () => Promise.reject(down) },
      root,
      job([i]),
    ).catch((e: unknown) => e);
    expect(err2).toBe(down);
    expect(isPermanentLaunchError(err2)).toBe(false);
  });
});
