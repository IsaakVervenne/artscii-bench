// The fingerprint of the host's global agent config. Every benchmark run inherits what the provider's
// harness loads globally on the T3 host: Claude reads `~/.claude/CLAUDE.md` with its `@` imports and the global
// skills, Antigravity the `GEMINI.md` and skills under its provider home. That config changes behaviour (an agent
// uses the tools its host notes mention), so it is a hidden variable in every result.
// This records it: per known location, the file's name and its SHA-256, and one combined hash.
//
// Nothing here reads a file's content beyond hashing it and finding `@` imports, and nothing that leaves this module
// holds content, an absolute path or account data: names start at `~` or at a labelled root such as `<T3 home>`,
// and a path outside both keeps only its base name. The T3 settings file holds endpoints and redacted secrets, so
// only one field of it is read (the instance's config folder), and it never leaves the runner.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { HostConfig, HostConfigEntry, HostConfigKind } from '@artscii/shared/host-config';

/** Claude Code follows `@` imports this many hops deep; deeper ones are not loaded, so not recorded either. */
export const MAX_IMPORT_DEPTH = 5;
/** Files counted per folder (a skill), and entries per fingerprint; past either the fingerprint says `truncated`. */
export const MAX_FOLDER_FILES = 5_000;
export const MAX_ENTRIES = 500;
/** A file larger than this is recorded by its size, not read: a skill can carry a video or a database. */
export const MAX_HASHED_BYTES = 32 * 1024 * 1024;
/** Bytes read per fingerprint in all; past it the fingerprint says `truncated` and the rest is left out. */
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_FOLDER_DEPTH = 8;
const MAX_NAME = 300;
/** Folders a skill may carry that are tooling, not something the harness reads. */
const SKIP_FOLDERS = new Set(['.git', 'node_modules']);
const DOMAIN = 'artscii-host-config-v1';

export interface HostConfigContext {
  /** The instance's driver from T3's caches (`claudeAgent`, `antigravity`, `codex`). */
  driver: string;
  /** The user's home on the T3 host. */
  home: string;
  /** Where T3 keeps `caches/` and `userdata/`. */
  t3Home: string;
  /** The instance's own config folder (T3's `homePath`, Claude's `CLAUDE_CONFIG_DIR`), when it has one. */
  instanceHome: string | null;
}

interface Root {
  /** How names under this root start: `~/.claude`, `<T3 home>/userdata/providers/antigravity/1`. */
  label: string;
  dir: string;
}

/** One kind of thing to look for under each root, at a path relative to the root. */
interface Item {
  kind: Exclude<HostConfigKind, 'import'>;
  path: string;
}

export interface HostConfigTable {
  /** Bump the version whenever the roots or items change: old and new hashes would not be comparable. */
  scheme: string;
  roots(ctx: HostConfigContext): Root[];
  items: readonly Item[];
}

/**
 * Where each driver's harness reads global config. Over-inclusive on purpose: a location the harness may read is
 * listed, because a change there that goes unrecorded is worse than a fingerprint that differs for a file the
 * harness skipped. ADR 0026 says what this leaves out.
 */
export const HOST_CONFIG_TABLES: Readonly<Record<string, HostConfigTable>> = {
  claudeAgent: {
    scheme: 'claudeAgent@1',
    roots: (ctx) => [
      // T3 sets the instance's `homePath` as Claude's config folder, but real runs showed `~/.claude/CLAUDE.md`
      // loaded next to it, so both are read.
      { label: '~/.claude', dir: path.join(ctx.home, '.claude') },
      ...(ctx.instanceHome ? [{ label: '', dir: ctx.instanceHome }] : []),
    ],
    items: [
      { kind: 'instructions', path: 'CLAUDE.md' },
      { kind: 'skill', path: 'skills' },
      { kind: 'agent', path: 'agents' },
    ],
  },
  antigravity: {
    scheme: 'antigravity@1',
    roots: (ctx) => {
      // T3 gives each Antigravity instance a provider home named by a 64-digit hash. The hash is not shown (it may
      // stand for the account); the folders are numbered in name order instead.
      const base = path.join(ctx.t3Home, 'userdata', 'providers', 'antigravity');
      const homes = listDir(base)
        .filter((e) => isDir(path.join(base, e)))
        .sort();
      return [
        { label: '~/.gemini', dir: path.join(ctx.home, '.gemini') },
        ...homes.map((e, i) => ({
          label: `<T3 home>/userdata/providers/antigravity/${i + 1}`,
          dir: path.join(base, e),
        })),
      ];
    },
    items: [
      { kind: 'instructions', path: 'GEMINI.md' },
      { kind: 'skill', path: path.join('config', 'skills') },
    ],
  },
  codex: {
    scheme: 'codex@1',
    // Codex reads its config folder (`CODEX_HOME`, `~/.codex` by default, which T3's instance `homePath` may move)
    // and user skills under `~/.agents/skills` as well.
    roots: (ctx) => [
      { label: '~/.codex', dir: path.join(ctx.home, '.codex') },
      ...(ctx.instanceHome ? [{ label: '', dir: ctx.instanceHome }] : []),
      { label: '~/.agents', dir: path.join(ctx.home, '.agents') },
    ],
    items: [
      { kind: 'instructions', path: 'AGENTS.md' },
      { kind: 'instructions', path: 'AGENTS.override.md' },
      { kind: 'skill', path: 'skills' },
    ],
  },
};

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** `stat`, following links; null for a missing path or a broken link. */
function statOf(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

const isDir = (p: string) => statOf(p)?.isDirectory() === true;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const slash = (p: string) => p.split(path.sep).join('/');

function within(parent: string, child: string): string | null {
  const rel = path.relative(parent, child);
  if (rel === '') return '';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

class Fingerprint {
  readonly entries: HostConfigEntry[] = [];
  truncated = false;
  private readonly seen = new Set<string>();
  private bytesRead = 0;

  private readonly ctx: HostConfigContext;
  private readonly roots: Root[];
  /** Real paths a file may sit in to be read: the home, T3's home and every root. */
  private readonly bounds: string[];

  // Plain fields, not parameter properties: the runner runs as TypeScript without a build (erasableSyntaxOnly).
  constructor(ctx: HostConfigContext, roots: Root[]) {
    this.ctx = ctx;
    this.roots = roots;
    this.bounds = [ctx.home, ctx.t3Home, ...roots.map((r) => r.dir)].flatMap((d) => {
      try {
        return [realpathSync(d)];
      } catch {
        return [];
      }
    });
  }

  /**
   * Whether a real path lies inside the known roots. A link or an `@` import that leads anywhere else is not
   * followed: a skill linked to `/` or to a media folder would otherwise be read file by file, and an import of a
   * system file would be hashed. Left out, it marks the fingerprint partial rather than passing silently.
   */
  inBounds(real: string): boolean {
    if (this.bounds.some((b) => within(b, real) !== null)) return true;
    this.truncated = true;
    return false;
  }

  /** Counts bytes against the budget; false (and `truncated`) once a read would go past it. */
  private budget(size: number): boolean {
    if (this.bytesRead + size > MAX_TOTAL_BYTES) {
      this.truncated = true;
      return false;
    }
    this.bytesRead += size;
    return true;
  }

  /** The name a path is shown by: under the longest root, else under `~`, else only its base name. */
  display(abs: string): string {
    let best: { root: Root; rel: string } | null = null;
    for (const root of this.roots) {
      const rel = within(root.dir, abs);
      if (rel !== null && (!best || root.dir.length > best.root.dir.length)) best = { root, rel };
    }
    if (best) return best.rel ? `${best.root.label}/${slash(best.rel)}` : best.root.label;
    const home = within(this.ctx.home, abs);
    if (home !== null) return home ? `~/${slash(home)}` : '~';
    const t3 = within(this.ctx.t3Home, abs);
    if (t3 !== null) return t3 ? `<T3 home>/${slash(t3)}` : '<T3 home>';
    return `<outside home>/${path.basename(abs)}`;
  }

  add(entry: HostConfigEntry): void {
    if (this.seen.has(entry.name)) return;
    if (this.entries.length >= MAX_ENTRIES || entry.name.length > MAX_NAME) {
      this.truncated = true;
      return;
    }
    this.seen.add(entry.name);
    this.entries.push(entry);
  }

  /** Whether a path, its links followed, stays inside the known roots. */
  fileInBounds(abs: string): boolean {
    try {
      return this.inBounds(realpathSync(abs));
    } catch {
      return false;
    }
  }

  /** A file's hash, or null (and `truncated`) when it cannot be read. */
  hashFile(abs: string, st: Stats): string | null {
    if (st.size > MAX_HASHED_BYTES) return sha256(`too-large:${st.size}`);
    if (!this.budget(st.size)) return null;
    try {
      return sha256(readFileSync(abs));
    } catch {
      this.truncated = true;
      return null;
    }
  }

  /** The hash over a folder's files (relative name and hash each, in name order) and how many there are. */
  hashFolder(dir: string): { sha256: string; files: number } {
    const lines: string[] = [];
    const visited = new Set<string>();
    const walk = (abs: string, rel: string, depth: number) => {
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        return;
      }
      // A link back up the tree would loop forever.
      if (visited.has(real)) return;
      visited.add(real);
      if (!this.inBounds(real)) return;
      if (depth > MAX_FOLDER_DEPTH) {
        this.truncated = true;
        return;
      }
      for (const name of listDir(abs).sort()) {
        if (lines.length >= MAX_FOLDER_FILES) {
          this.truncated = true;
          return;
        }
        const child = path.join(abs, name);
        const childRel = rel ? `${rel}/${name}` : name;
        const st = statOf(child);
        if (!st) continue;
        if (st.isDirectory()) {
          if (!SKIP_FOLDERS.has(name)) walk(child, childRel, depth + 1);
        } else if (st.isFile() && this.fileInBounds(child)) {
          const hash = this.hashFile(child, st);
          if (hash) lines.push(`${childRel}\u0000${hash}\n`);
        }
      }
    };
    walk(dir, '', 0);
    return { sha256: sha256(lines.join('')), files: lines.length };
  }

  /** An instruction file and, by name, the files it imports with `@path`, as deep as the harness follows them. */
  instructions(abs: string, kind: 'instructions' | 'import', depth: number, chain: Set<string>) {
    const st = statOf(abs);
    if (!st?.isFile()) return;
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      return;
    }
    if (chain.has(real) || !this.inBounds(real)) return;
    // Recorded by its size like any other large file: no harness loads 32 MiB of instructions.
    if (st.size > MAX_HASHED_BYTES) {
      this.add({ kind, name: this.display(abs), sha256: sha256(`too-large:${st.size}`), files: 1 });
      return;
    }
    if (!this.budget(st.size)) return;
    let bytes: Buffer;
    try {
      bytes = readFileSync(abs);
    } catch {
      this.truncated = true;
      return;
    }
    this.add({ kind, name: this.display(abs), sha256: sha256(bytes), files: 1 });
    if (depth >= MAX_IMPORT_DEPTH) return;
    const next = new Set(chain).add(real);
    for (const target of importsOf(bytes.toString('utf8'), path.dirname(abs), this.ctx.home)) {
      this.instructions(target, 'import', depth + 1, next);
    }
  }

  item(root: Root, item: Item): void {
    const at = path.join(root.dir, item.path);
    if (item.kind === 'instructions') {
      this.instructions(at, 'instructions', 0, new Set());
      return;
    }
    for (const name of listDir(at).sort()) {
      const abs = path.join(at, name);
      const st = statOf(abs);
      if (!st) continue;
      if (item.kind === 'skill' && st.isDirectory()) {
        if (!this.fileInBounds(abs)) continue;
        // One entry per skill: a skill folder can hold hundreds of files, and the harness loads it as one.
        this.add({ kind: 'skill', name: `${this.display(abs)}/`, ...this.hashFolder(abs) });
      } else if (item.kind === 'agent' && st.isFile() && name.endsWith('.md')) {
        if (!this.fileInBounds(abs)) continue;
        const hash = this.hashFile(abs, st);
        if (hash) this.add({ kind: 'agent', name: this.display(abs), sha256: hash, files: 1 });
      }
    }
  }
}

/**
 * The `@path` imports of an instruction file, resolved to files that exist. Code blocks and code spans are skipped,
 * as Claude Code skips them; `~/` is the home, a relative path starts at the importing file's folder. An `@` that
 * names no file (a package name, a handle) is ignored.
 */
export function importsOf(text: string, dir: string, home: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of line.replace(/`[^`]*`/g, ' ').matchAll(/(?:^|\s)@(\S+)/g)) {
      const raw = m[1]!;
      const abs = raw.startsWith('~/')
        ? path.join(home, raw.slice(2))
        : path.isAbsolute(raw)
          ? raw
          : path.resolve(dir, raw);
      if (statOf(abs)?.isFile() && !out.includes(abs)) out.push(abs);
    }
  }
  return out;
}

/** The combined hash: over the scheme and every entry, in name order, so the table's order does not matter. */
export function combinedHash(scheme: string, entries: readonly HostConfigEntry[]): string {
  const lines = [...entries]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((e) => `${e.kind}\u0000${e.name}\u0000${e.sha256}\u0000${e.files}\n`);
  return sha256(`${DOMAIN}\n${scheme}\n${lines.join('')}`);
}

/** The fingerprint for one driver, or null for a driver without a table. Never throws for a missing file. */
export function hostConfigFingerprint(ctx: HostConfigContext): HostConfig | null {
  const table = HOST_CONFIG_TABLES[ctx.driver];
  if (!table) return null;
  const seenDirs = new Set<string>();
  const roots: Root[] = [];
  for (const root of table.roots(ctx)) {
    const dir = path.resolve(root.dir);
    let key = dir;
    try {
      key = realpathSync(dir);
    } catch {
      // A root that does not exist adds nothing, but keeps its label for display.
    }
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    roots.push({ label: root.label, dir });
  }
  // A root without a label (the instance's own config folder) is named by where it is.
  const fp = new Fingerprint(ctx, []);
  const labelled = roots.map((r) => (r.label ? r : { ...r, label: fp.display(r.dir) }));
  const print = new Fingerprint(ctx, labelled);
  for (const root of labelled) for (const item of table.items) print.item(root, item);
  return {
    scheme: table.scheme,
    sha256: combinedHash(table.scheme, print.entries),
    entries: print.entries,
    truncated: print.truncated,
  };
}

const settingsSchema = z.looseObject({
  providerInstances: z
    .record(
      z.string(),
      z.looseObject({
        config: z.looseObject({ homePath: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

/**
 * The instance's config folder from T3's settings (`providerInstances.<id>.config.homePath`), or null. Only this
 * field is read; the file also holds endpoints and secrets.
 */
export function instanceHomeOf(t3Home: string, instanceId: string, home: string): string | null {
  try {
    const parsed = settingsSchema.safeParse(
      JSON.parse(readFileSync(path.join(t3Home, 'userdata', 'settings.json'), 'utf8')),
    );
    const raw = parsed.success
      ? parsed.data.providerInstances?.[instanceId]?.config?.homePath?.trim()
      : undefined;
    if (!raw) return null;
    if (raw === '~') return home;
    if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
    return path.isAbsolute(raw) ? raw : null;
  } catch {
    return null;
  }
}
