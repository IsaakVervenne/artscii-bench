// The agentic collection rules. The agent works in the run folder, which is its T3
// project's root, so the answer is a file there. Only files that are new or changed since the turn was sent
// count, so a parent `index.html` staged for a follow-up is not taken as the new answer.
//
// | Situation                                          | Result                                      |
// | `index.html` in the run folder                     | `file`                                      |
// | exactly one other `.html` file                     | `file-renamed`, warned                      |
// | no file, an existing `.html` path outside named    | fails as `misplaced-file`, path reported    |
// | HTML next to other web files (`app.js`, ...)       | fails as `single-file`, HTML kept as proof  |
// | no file, one fenced html block in the last message | `fenced-fallback`, warned                   |
// | a file or block without `</html>`, unclosed fence  | fails as `truncated`                        |
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CollectedOutput } from '@artscii/shared/launcher';

/**
 * The manual rules for a reply (fenced blocks or a bare document). The server's `collectManualAnswer` is
 * injected rather than imported: the runner can be a process of its own and must not import server code.
 */
export type FencedCollector = (
  text: string,
) =>
  | { ok: true; html: string; extraction: 'fenced' | 'manual'; warnings: string[] }
  | { ok: false; error: 'truncated' | 'no-html'; detail: string };

/** Hidden folders hold tool state (`.claude/`, `.git/`), not answers. */
const SKIP_DIR = (name: string) => name.startsWith('.') || name === 'node_modules';
const MAX_FILES = 2000;

/** Files that make a piece depend on more than one file (plan: "several files"). */
const WEB_ASSET =
  /\.(?:m?js|cjs|ts|css|json|wasm|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm)$/i;
const HTML = /\.html?$/i;
const DOCUMENT_END = /<\/html\s*>/i;

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Path relative to `folder`, with forward slashes, → SHA-256 of the content. */
export function snapshotFolder(folder: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(folder)) return out;
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIR(entry.name)) walk(full);
      } else if (entry.isFile() && !entry.name.startsWith('.')) {
        if (++count > MAX_FILES) return;
        out[path.relative(folder, full).split(path.sep).join('/')] = sha256(readFileSync(full));
      }
    }
  };
  walk(folder);
  return out;
}

/**
 * The newest modification time (ms) of what the collection rules read from `folder`: the folder itself, the
 * subfolders `snapshotFolder` walks and the files it hashes. A folder's own time moves when an entry is added,
 * removed or renamed in it, so a file a later turn deleted or added counts too. Null when the folder is missing.
 * Used by the late watch to tell whether a later turn on the thread touched the run folder.
 */
export function newestChangeMs(folder: string): number | null {
  if (!existsSync(folder)) return null;
  let newest = statSync(folder).mtimeMs;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR(entry.name)) continue;
        newest = Math.max(newest, statSync(full).mtimeMs);
        walk(full);
      } else if (entry.isFile() && !entry.name.startsWith('.')) {
        newest = Math.max(newest, statSync(full).mtimeMs);
      }
    }
  };
  walk(folder);
  return newest;
}

/** Files new or changed since `before`. */
export function changedFiles(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  return Object.keys(after)
    .filter((f) => before[f] !== after[f])
    .sort();
}

// An absolute path to an .html file, Windows (`C:\...`, `C:/...`) or POSIX, as an agent writes it in a reply.
const ABSOLUTE_HTML = /(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?]*?\.html?\b/g;

function isInside(folder: string, file: string): boolean {
  const rel = path.relative(path.resolve(folder), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** An existing `.html` file outside the run folder that the reply names, or null. */
export function misplacedPath(folder: string, reply: string): string | null {
  for (const m of reply.matchAll(ABSOLUTE_HTML)) {
    // Git Bash spells C:\ as /c/; agents report either form.
    const raw = m[0].replace(/^\/([a-zA-Z])\//, (_, d: string) => `${d.toUpperCase()}:/`);
    const candidate = path.resolve(raw);
    if (isInside(folder, candidate)) continue;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not there: an example path in prose, not a misplaced answer.
    }
  }
  return null;
}

export interface AgenticCollection {
  result: CollectedOutput;
  /** Files to copy to the runner's archive: the taken file, or the evidence of a failed collection. */
  keep: string[];
}

export function collectAgentic(args: {
  folder: string;
  before: Record<string, string>;
  lastReply: string;
  reportedModel: string | null;
  fenced: FencedCollector;
}): AgenticCollection {
  const { folder, before, lastReply, reportedModel } = args;
  const changed = changedFiles(before, snapshotFolder(folder));
  const htmlFiles = changed.filter((f) => HTML.test(f));
  const assets = changed.filter((f) => WEB_ASSET.test(f));

  const take = (
    rel: string,
    extraction: 'file' | 'file-renamed',
    warnings: string[],
  ): AgenticCollection => {
    const html = readFileSync(path.join(folder, rel), 'utf8');
    if (assets.length > 0) {
      return {
        result: {
          ok: false,
          error: 'single-file',
          detail: `${rel} comes with ${assets.join(', ')}; the piece must be one self-contained file`,
        },
        keep: [rel, ...assets],
      };
    }
    if (!DOCUMENT_END.test(html)) {
      return {
        result: { ok: false, error: 'truncated', detail: `${rel} has no </html>` },
        keep: [rel],
      };
    }
    return { result: { ok: true, html, extraction, warnings, reportedModel }, keep: [rel] };
  };

  if (htmlFiles.includes('index.html')) {
    const others = htmlFiles.filter((f) => f !== 'index.html');
    const warnings = others.length
      ? [`The run folder also holds ${others.join(', ')}; index.html was taken.`]
      : [];
    return take('index.html', 'file', warnings);
  }
  if (htmlFiles.length === 1) {
    const only = htmlFiles[0]!;
    return take(only, 'file-renamed', [
      `The agent wrote ${only} instead of index.html; it was taken.`,
    ]);
  }
  if (htmlFiles.length > 1) {
    return {
      result: {
        ok: false,
        error: 'single-file',
        detail: `no index.html, but ${htmlFiles.length} HTML files: ${htmlFiles.join(', ')}`,
      },
      keep: htmlFiles,
    };
  }

  const outside = misplacedPath(folder, lastReply);
  if (outside) {
    return {
      result: {
        ok: false,
        error: 'misplaced-file',
        detail: `the agent wrote ${outside}, outside the run folder ${folder}`,
      },
      keep: [],
    };
  }

  const fenced = args.fenced(lastReply);
  if (!fenced.ok) {
    const detail =
      fenced.error === 'no-html'
        ? `no HTML file in the run folder, and the last reply has none either (${fenced.detail})`
        : fenced.detail;
    return { result: { ok: false, error: fenced.error, detail }, keep: [] };
  }
  return {
    result: {
      ok: true,
      html: fenced.html,
      extraction: 'fenced-fallback',
      warnings: [
        'The agent wrote no file; the HTML was taken from its last reply.',
        ...fenced.warnings,
      ],
      reportedModel,
    },
    keep: [],
  };
}
