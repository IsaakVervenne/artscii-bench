import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostConfigSchema } from '@artscii/shared/host-config';
import {
  combinedHash,
  hostConfigFingerprint,
  importsOf,
  instanceHomeOf,
  type HostConfigContext,
} from './fingerprint.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
// A user name that must never show up in a fingerprint, whatever the temp folder is called on the test machine.
const USER = 'secret-user';
const AG_HASH = 'a'.repeat(64);

let dir: string;
let home: string;
let t3Home: string;

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const ctx = (over: Partial<HostConfigContext> = {}): HostConfigContext => ({
  driver: 'claudeAgent',
  home,
  t3Home,
  instanceHome: null,
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-hostconfig-'));
  home = path.join(dir, 'home', USER);
  t3Home = path.join(home, '.t3');
  // The host's shared global folder, outside `~/.claude`, which CLAUDE.md imports by absolute path and the skills
  // folder links into.
  const shared = path.join(home, 'code', 'agent-notes', 'global');
  write(path.join(shared, 'AGENTS.md'), 'Working style.\n@hosts/studio.md\n');
  write(path.join(shared, 'hosts', 'studio.md'), 'shots runs on capture-host.\n');
  write(path.join(shared, 'skills', 'shots', 'SKILL.md'), '---\nname: shots\n---\n');
  write(path.join(shared, 'skills', 'shots', 'scripts', 'run.sh'), 'echo shots\n');
  write(
    path.join(home, '.claude', 'CLAUDE.md'),
    [
      '<!-- generated -->',
      `@${path.join(shared, 'AGENTS.md')}`,
      '@~/code/agent-notes/global/hosts/studio.md',
      '@./local.md',
      '@does-not-exist.md and @artscii/shared are no files',
      '`@./in-code-span.md`',
      '```',
      '@./in-code-block.md',
      '```',
      '',
    ].join('\n'),
  );
  write(path.join(home, '.claude', 'local.md'), 'Local notes.\n@CLAUDE.md\n');
  write(path.join(home, '.claude', 'in-code-span.md'), 'never imported\n');
  write(path.join(home, '.claude', 'in-code-block.md'), 'never imported\n');
  mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  symlinkSync(path.join(shared, 'skills', 'shots'), path.join(home, '.claude', 'skills', 'shots'));
  write(path.join(home, '.claude', 'skills', 'writing', 'SKILL.md'), 'write well\n');
  write(path.join(home, '.claude', 'skills', 'loose-file.md'), 'not a skill folder\n');
  write(path.join(home, '.claude', 'agents', 'reviewer.md'), 'review\n');
  write(path.join(home, '.claude', 'agents', 'notes.txt'), 'not an agent\n');
  // Content and account data that must never leave the runner.
  write(path.join(home, '.claude', '.credentials.json'), '{"token":"sk-secret"}');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the host config fingerprint', () => {
  it('lists Claude’s global instructions, their imports, skills and agents by name and hash', () => {
    const fp = hostConfigFingerprint(ctx())!;
    expect(hostConfigSchema.parse(fp)).toEqual(fp);
    expect(fp.scheme).toBe('claudeAgent@1');
    expect(fp.truncated).toBe(false);
    expect(fp.entries.map((e) => [e.kind, e.name, e.files])).toEqual([
      ['instructions', '~/.claude/CLAUDE.md', 1],
      ['import', '~/code/agent-notes/global/AGENTS.md', 1],
      ['import', '~/code/agent-notes/global/hosts/studio.md', 1],
      ['import', '~/.claude/local.md', 1],
      ['skill', '~/.claude/skills/shots/', 2],
      ['skill', '~/.claude/skills/writing/', 1],
      ['agent', '~/.claude/agents/reviewer.md', 1],
    ]);
    const agents = fp.entries.find((e) => e.name.endsWith('AGENTS.md'))!;
    expect(agents.sha256).toBe(sha('Working style.\n@hosts/studio.md\n'));
    expect(fp.sha256).toBe(combinedHash(fp.scheme, fp.entries));
  });

  it('holds no content, no absolute path and no user name', () => {
    const text = JSON.stringify(hostConfigFingerprint(ctx()));
    expect(text).not.toContain(USER);
    expect(text).not.toContain(dir);
    expect(text).not.toContain('Working style');
    expect(text).not.toContain('sk-secret');
    expect(text).not.toContain('credentials');
  });

  it('changes its combined hash when a file changes, and only then', () => {
    const before = hostConfigFingerprint(ctx())!;
    expect(hostConfigFingerprint(ctx())!.sha256).toBe(before.sha256);
    write(path.join(home, 'code', 'agent-notes', 'global', 'hosts', 'studio.md'), 'changed\n');
    const changed = hostConfigFingerprint(ctx())!;
    expect(changed.sha256).not.toBe(before.sha256);
    write(path.join(home, 'code', 'agent-notes', 'global', 'skills', 'shots', 'extra.md'), 'x');
    const skill = hostConfigFingerprint(ctx())!;
    expect(skill.sha256).not.toBe(changed.sha256);
    expect(skill.entries.find((e) => e.name === '~/.claude/skills/shots/')!.files).toBe(3);
  });

  it('reads the instance’s own config folder next to ~/.claude', () => {
    const instanceHome = path.join(home, '.claude-work');
    write(path.join(instanceHome, 'skills', 'synced', 'one', 'SKILL.md'), 'synced\n');
    const fp = hostConfigFingerprint(ctx({ instanceHome }))!;
    expect(fp.entries.map((e) => e.name)).toContain('~/.claude-work/skills/synced/');
    // The same folder as ~/.claude is read once.
    const same = hostConfigFingerprint(ctx({ instanceHome: path.join(home, '.claude') }))!;
    expect(same).toEqual(hostConfigFingerprint(ctx()));
  });

  it('names a folder outside the home by its base name only', () => {
    const outside = path.join(dir, 'srv', USER, 'claude-config');
    write(path.join(outside, 'CLAUDE.md'), 'elsewhere\n');
    const fp = hostConfigFingerprint(ctx({ instanceHome: outside }))!;
    expect(fp.entries.map((e) => e.name)).toContain('<outside home>/claude-config/CLAUDE.md');
    expect(JSON.stringify(fp)).not.toContain(USER);
  });

  it('does not follow a link or an import out of the home and the roots', () => {
    const outside = path.join(dir, 'srv', 'media');
    write(path.join(outside, 'film.txt'), 'not config\n');
    write(path.join(outside, 'notes.md'), 'system notes\n');
    symlinkSync(outside, path.join(home, '.claude', 'skills', 'media'));
    write(path.join(home, '.claude', 'agents', 'real.md'), 'real agent\n');
    symlinkSync(path.join(outside, 'notes.md'), path.join(home, '.claude', 'agents', 'linked.md'));
    write(
      path.join(home, '.claude', 'local.md'),
      `Local notes.\n@${path.join(outside, 'notes.md')}\n`,
    );
    const fp = hostConfigFingerprint(ctx())!;
    const names = fp.entries.map((e) => e.name);
    expect(names).not.toContain('~/.claude/skills/media/');
    expect(names).not.toContain('~/.claude/agents/linked.md');
    expect(names).toContain('~/.claude/agents/real.md');
    expect(names.some((n) => n.includes('notes.md'))).toBe(false);
    expect(fp.truncated).toBe(true);
  });

  it('numbers Antigravity’s provider homes instead of showing their hash', () => {
    const provider = path.join(t3Home, 'userdata', 'providers', 'antigravity', AG_HASH);
    write(path.join(provider, 'GEMINI.md'), 'gemini notes\n');
    mkdirSync(path.join(provider, 'config', 'skills'), { recursive: true });
    symlinkSync(
      path.join(home, 'code', 'agent-notes', 'global', 'skills', 'shots'),
      path.join(provider, 'config', 'skills', 'shots'),
    );
    write(path.join(home, '.gemini', 'GEMINI.md'), 'global gemini\n');
    const fp = hostConfigFingerprint(ctx({ driver: 'antigravity' }))!;
    expect(fp.scheme).toBe('antigravity@1');
    expect(fp.entries.map((e) => [e.kind, e.name])).toEqual([
      ['instructions', '~/.gemini/GEMINI.md'],
      ['instructions', '<T3 home>/userdata/providers/antigravity/1/GEMINI.md'],
      ['skill', '<T3 home>/userdata/providers/antigravity/1/config/skills/shots/'],
    ]);
    expect(JSON.stringify(fp)).not.toContain(AG_HASH);
  });

  it('gives an empty fingerprint for a host without global config, and none for an unknown driver', () => {
    const bare = hostConfigFingerprint(ctx({ home: path.join(dir, 'empty') }))!;
    expect(bare.entries).toEqual([]);
    expect(bare.sha256).toBe(combinedHash('claudeAgent@1', []));
    expect(hostConfigFingerprint(ctx({ driver: 'cursor' }))).toBeNull();
  });

  it('reads Codex’s AGENTS.md and skills under ~/.codex and ~/.agents', () => {
    write(path.join(home, '.codex', 'AGENTS.md'), 'codex notes\n');
    write(path.join(home, '.codex', 'skills', 'writing', 'SKILL.md'), 'write well\n');
    write(path.join(home, '.agents', 'skills', 'shots', 'SKILL.md'), 'shots\n');
    write(path.join(home, '.codex', 'auth.json'), '{"token":"sk-secret"}');
    const fp = hostConfigFingerprint(ctx({ driver: 'codex' }))!;
    expect(fp.scheme).toBe('codex@1');
    expect(fp.entries.map((e) => [e.kind, e.name])).toEqual([
      ['instructions', '~/.codex/AGENTS.md'],
      ['skill', '~/.codex/skills/writing/'],
      ['skill', '~/.agents/skills/shots/'],
    ]);
    expect(JSON.stringify(fp)).not.toContain('sk-secret');
  });

  it('follows a link loop in a skill folder without hanging', () => {
    const skill = path.join(home, '.claude', 'skills', 'writing');
    symlinkSync(skill, path.join(skill, 'loop'));
    const fp = hostConfigFingerprint(ctx())!;
    expect(fp.entries.find((e) => e.name === '~/.claude/skills/writing/')!.files).toBe(1);
  });
});

describe('imports and the instance home', () => {
  it('skips code, missing files and package names', () => {
    const claude = path.join(home, '.claude');
    const found = importsOf(
      '@./local.md\n`@./in-code-span.md`\n```\n@./in-code-block.md\n```\nmail me@example.test',
      claude,
      home,
    );
    expect(found).toEqual([path.join(claude, 'local.md')]);
  });

  it('reads only the homePath of the instance from T3’s settings', () => {
    write(
      path.join(t3Home, 'userdata', 'settings.json'),
      JSON.stringify({
        providerInstances: {
          claudeAgent_work: { config: { homePath: '~/.claude-work' } },
          claudeAgent_deepseek: {
            environment: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: '', sensitive: true }],
            config: { homePath: '/opt/deepseek' },
          },
          claudeAgent_rel: { config: { homePath: 'relative/path' } },
        },
      }),
    );
    expect(instanceHomeOf(t3Home, 'claudeAgent_work', home)).toBe(path.join(home, '.claude-work'));
    expect(instanceHomeOf(t3Home, 'claudeAgent_deepseek', home)).toBe('/opt/deepseek');
    expect(instanceHomeOf(t3Home, 'claudeAgent_rel', home)).toBeNull();
    expect(instanceHomeOf(t3Home, 'claudeAgent', home)).toBeNull();
    expect(instanceHomeOf(path.join(dir, 'no-t3'), 'claudeAgent', home)).toBeNull();
  });
});
