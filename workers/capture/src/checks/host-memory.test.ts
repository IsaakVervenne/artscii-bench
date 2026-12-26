// The capture host's memory for a crash's details: the cgroup's OOM kills during the run,
// read from a memory.events file, and null wherever the counter cannot be read.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostMemorySince, oomKillCount } from './host-memory.ts';

const dirs: string[] = [];
function events(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'artscii-host-memory-'));
  dirs.push(dir);
  const path = join(dir, 'memory.events');
  writeFileSync(path, text);
  return path;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('host-memory', () => {
  it('reads the oom_kill counter, not oom or oom_group_kill', () => {
    const path = events('low 0\nhigh 0\nmax 3\noom 2\noom_kill 4\noom_group_kill 1\n');
    expect(oomKillCount(path)).toBe(4);
  });

  it('counts the kills since the start of the run', () => {
    const path = events('oom 0\noom_kill 6\n');
    const host = hostMemorySince(4, path);
    expect(host.oomKills).toBe(2);
    expect(host.totalMb).toBeGreaterThan(0);
    expect(host.freeMb).toBeGreaterThanOrEqual(0);
  });

  it('says null when the counter cannot be read, before or now', () => {
    expect(oomKillCount(join(tmpdir(), 'artscii-no-such-dir', 'memory.events'))).toBeNull();
    expect(oomKillCount(events('low 0\n'))).toBeNull();
    expect(hostMemorySince(null, events('oom_kill 1\n')).oomKills).toBeNull();
    expect(hostMemorySince(1, events('low 0\n')).oomKills).toBeNull();
  });
});
