// The host's global agent config as one turn saw it: which global instruction files and skills the
// provider's harness could load on the T3 host, by name and SHA-256 only. The runner computes it when it sends the
// turn (runner/src/hostconfig/), the server keeps it on the `turn` row, and the output page shows the combined hash,
// so two runs under different host config read differently. Never content, never an absolute path with a user
// name, never account data: a name is relative to `~` or to a labelled location such as `<T3 home>`.
import { z } from 'zod';

const sha = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * `instructions`: a global instruction file (`~/.claude/CLAUDE.md`, `GEMINI.md`); `import`: a file one of them
 * pulls in with `@path`; `skill`: one global skill folder; `agent`: one global subagent definition.
 */
export const HOST_CONFIG_KINDS = ['instructions', 'import', 'skill', 'agent'] as const;
export type HostConfigKind = (typeof HOST_CONFIG_KINDS)[number];

export const hostConfigEntrySchema = z.strictObject({
  kind: z.enum(HOST_CONFIG_KINDS),
  /** `~/.claude/CLAUDE.md`, `~/.claude/skills/shots/`, `<T3 home>/userdata/providers/antigravity/1/GEMINI.md`. */
  name: z.string().min(1).max(300),
  /** A file's SHA-256; for a folder the SHA-256 over its files' relative names and hashes. */
  sha256: sha,
  /** 1 for a file; for a folder the number of files it holds. */
  files: z.int().min(0).max(1_000_000),
});
export type HostConfigEntry = z.infer<typeof hostConfigEntrySchema>;

export const hostConfigSchema = z.strictObject({
  /**
   * The driver's location table and its version (`claudeAgent@1`). A table that reads other locations gets a new
   * version, because its hashes are not comparable with the old ones (the same rule as a check version).
   */
  scheme: z.string().regex(/^[A-Za-z0-9_-]{1,50}@[0-9]{1,4}$/),
  /** SHA-256 over the scheme and every entry's name and hash: the one value two runs compare by. */
  sha256: sha,
  entries: z.array(hostConfigEntrySchema).max(500),
  /**
   * Some files or entries were left out (past the runner's caps, unreadable, or a link out of the known roots), so
   * the hash covers only part of the config.
   */
  truncated: z.boolean(),
});
export type HostConfig = z.infer<typeof hostConfigSchema>;

/** The first 12 hex digits of the combined hash, as the output page shows it. */
export function shortHostConfigHash(config: HostConfig): string {
  return config.sha256.slice(0, 12);
}
