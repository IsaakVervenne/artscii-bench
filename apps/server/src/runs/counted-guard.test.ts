import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Every query that counts runs or scores must leave flagged runs out through countedRun(). This
// test reads the server source and finds every `FROM run <alias>` and `JOIN run <alias>`. Each needs
// countedRun('<alias>') in the same prepare() call, written there or through a const of the same file whose
// text holds it (such as SCORABLE), unless it is one of the reviewed single-run queries below. A new stats,
// results or queue query that forgets the rule fails here instead of quietly counting mistaken runs.
//
// The same for scores. A fake judge run is flagged, but its score is an ordinary `score` row of a counted
// output, so every `FROM score <alias>` and `JOIN score <alias>` needs countedScore('<alias>') the same way.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Queries that read or change one run by id and count nothing, as `<file>#<function>`, with the reason. */
const NOT_COUNTING: Record<string, string> = {
  'runs/queries.ts#getOutput':
    'shows one output with its flag, so a flagged output can still be opened',
  'runs/queries.ts#setRunFlag': 'sets or clears the flag of one run',
  'runner-api/store.ts#prepareQueries':
    'reads the one run a T3 job delivers to, for its output meta, and updates that run',
  'batches/board.ts#markArchivedByHand':
    'checks that one run exists after a refused archive update',
  'metrics/store.ts#recordTurnMetrics':
    'reads whether the one run whose turn it stores had subagents on',
  'followups/store.ts#readRun': 'reads the one run a follow-up or a history view names, by id',
  'metrics/queries.ts#turnMetricsForOutput':
    "shows one output's turn metrics, so a flagged output's metrics still open",
  'runner-api/service.ts#archiveRetryQueries':
    "maintenance: archives the T3 threads of this host's archive-pending runs, flagged ones too, and counts nothing",
  'checks/store.ts#outputContextQuery':
    "reads one output's prompt version for its checks; flagged outputs can still be checked by hand",
  'exports/store.ts#outputContextQuery':
    "reads one output's prompt and target for its export page and title card; the user may export a flagged output by hand",
  'judges/store.ts#judgeRunQueries':
    "reads one judge run by id, or the judge runs of one output for its page; judge runs are never counted as a model's",
  'limits/override.ts#startAnyway':
    'reads the status of the one run Start anyway names, before it records the override on its queued job',
  'limits/gate.ts#prepareJobQueries':
    'joins run only to place a turn job on its target; the limit gate counts every started turn, flagged or not',
};

/** Queries that read scores without countedScore(), as `<file>#<function>`, with the reason. */
const SCORE_NOT_COUNTING: Record<string, string> = {
  'scores/queries.ts#upsertHumanScore':
    'reads back the one human score it just wrote, by output, judge and rubric',
  'judges/store.ts#judgeRunQueries':
    "lists one output's judge runs with the score each gave, fake and flagged ones too, for its page; averages nothing",
  'batches/board.ts#boardSnapshot':
    "shows each judge run's own score next to it on the run board, which shows fake runs on purpose; averages nothing",
};

const RUN_TABLE = /\b(?:FROM|JOIN)\s+run\b(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/g;
const SCORE_TABLE = /\b(?:FROM|JOIN)\s+score\b(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/g;
const NOT_AN_ALIAS = new Set([
  'WHERE',
  'ON',
  'JOIN',
  'LEFT',
  'INNER',
  'ORDER',
  'GROUP',
  'LIMIT',
  'SET',
]);
// The end of a better-sqlite3 call: `db.prepare(...)` followed by `.get(`, `.all(`, `.run(` or `.iterate(`, or a
// statement kept for later, whose template literal closes the call before a `,` or `;`.
const CALL_END = /\)\s*\.(?:get|all|run|iterate)\(|`\s*,?\s*\)\s*[,;]/g;
const COUNTED = /countedRun\(\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")?\s*\)/g;
const COUNTED_SCORE = /countedScore\(\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")?\s*\)/g;

interface Rule {
  name: 'run' | 'score';
  table: RegExp;
  counted: RegExp;
  /** The alias countedRun() or countedScore() uses when called without one. */
  defaultAlias: string;
}

const RUN_RULE: Rule = { name: 'run', table: RUN_TABLE, counted: COUNTED, defaultAlias: 'r' };
const SCORE_RULE: Rule = {
  name: 'score',
  table: SCORE_TABLE,
  counted: COUNTED_SCORE,
  defaultAlias: 's',
};

interface RunJoin {
  where: string;
  alias: string;
  counted: boolean;
}

function countedAliases(text: string, rule: Rule): Set<string> {
  return new Set([...text.matchAll(rule.counted)].map((m) => m[1] ?? m[2] ?? rule.defaultAlias));
}

function runJoins(source: string, file: string, rule: Rule = RUN_RULE): RunJoin[] {
  const joins: RunJoin[] = [];
  for (const m of source.matchAll(rule.table)) {
    const alias = m[1] && !NOT_AN_ALIAS.has(m[1].toUpperCase()) ? m[1] : rule.name;
    CALL_END.lastIndex = m.index;
    const end = CALL_END.exec(source);
    if (!end) throw new Error(`${file}: no end of the prepare() call after "${m[0]}"`);
    const call = source.slice(m.index, end.index);
    const fn =
      [...source.slice(0, m.index).matchAll(/function\s+(\w+)/g)].at(-1)?.[1] ?? '(top level)';
    const aliases = countedAliases(call, rule);
    for (const [, name] of call.matchAll(/\$\{([A-Za-z_]\w*)\}/g)) {
      const def = new RegExp(`const\\s+${name}\\s*=([\\s\\S]*?);\\r?\\n`).exec(source);
      if (def) for (const a of countedAliases(def[1]!, rule)) aliases.add(a);
    }
    joins.push({ where: `${file}#${fn}`, alias, counted: aliases.has(alias) });
  }
  return joins;
}

function serverJoins(rule: Rule = RUN_RULE): RunJoin[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((f) => f.replaceAll('\\', '/'))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .flatMap((f) => runJoins(readFileSync(path.join(SRC, f), 'utf8'), f, rule));
}

describe('countedRun in every query that joins run', () => {
  it('finds no run join without countedRun outside the reviewed single-run queries', () => {
    const joins = serverJoins();
    // A broken pattern would find nothing and pass; the run list, output view, flag and scoring queries exist.
    expect(joins.length).toBeGreaterThanOrEqual(5);
    const missing = joins
      .filter((j) => !j.counted && !(j.where in NOT_COUNTING))
      .map((j) => `${j.where} joins run as ${j.alias} without countedRun('${j.alias}')`);
    expect(missing).toEqual([]);
    // A stale exception would hide a later query with the same function name.
    const seen = new Set(joins.map((j) => j.where));
    expect(Object.keys(NOT_COUNTING).filter((k) => !seen.has(k))).toEqual([]);
  });

  it('finds no score read without countedScore outside the reviewed queries', () => {
    const joins = serverJoins(SCORE_RULE);
    // The results, the scoring queue, the board and the judge store read scores.
    expect(joins.length).toBeGreaterThanOrEqual(4);
    const missing = joins
      .filter((j) => !j.counted && !(j.where in SCORE_NOT_COUNTING))
      .map((j) => `${j.where} reads score as ${j.alias} without countedScore('${j.alias}')`);
    expect(missing).toEqual([]);
    const seen = new Set(joins.map((j) => j.where));
    expect(Object.keys(SCORE_NOT_COUNTING).filter((k) => !seen.has(k))).toEqual([]);
    const forgot = `function aiMeans(db) {
      return db.prepare(\`SELECT AVG(s.overall) FROM score s JOIN output o ON o.id = s.output_id\`).all();
    }`;
    expect(runJoins(forgot, 'x.ts', SCORE_RULE)).toEqual([
      { where: 'x.ts#aiMeans', alias: 's', counted: false },
    ]);
    const kept = `function aiMeans(db) {
      return db.prepare(\`SELECT AVG(s.overall) FROM score s WHERE \${countedScore('s')}\`).all();
    }`;
    expect(runJoins(kept, 'x.ts', SCORE_RULE)[0]?.counted).toBe(true);
  });

  it('adds fakeRun() back only in the run board and the capture and check sweeps', () => {
    // fakeRun() lets flagged fake runs through. Anywhere else, `countedRun('r') OR fakeRun('r')`
    // would pass the test above while a canned tulip counted.
    const users = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .map((f) => f.replaceAll('\\', '/'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'runs/counted.ts')
      .filter((f) => /\$\{fakeRun\(/.test(readFileSync(path.join(SRC, f), 'utf8')))
      .sort();
    expect(users).toEqual(['batches/board.ts', 'captures/store.ts', 'checks/store.ts']);
  });

  it('notices a query that forgets the rule, or adds it for the wrong alias', () => {
    const forgot = `function stats(db) {
      return db.prepare(\`SELECT COUNT(*) FROM output o JOIN run r ON r.id = o.run_id\`).get();
    }`;
    expect(runJoins(forgot, 'x.ts')).toEqual([{ where: 'x.ts#stats', alias: 'r', counted: false }]);
    const wrongAlias = `function stats(db) {
      return db.prepare(\`SELECT 1 FROM run r2 JOIN run r ON r.id = r2.id WHERE \${countedRun('r')}\`).all();
    }`;
    expect(runJoins(wrongAlias, 'x.ts').map((j) => j.counted)).toEqual([false, true]);
    const throughConst = `const OK = \`r.status = 'done' AND \${countedRun('r')}\`;\nfunction q(db) {
      return db.prepare(\`SELECT 1 FROM run r WHERE \${OK}\`).all();
    }`;
    expect(runJoins(throughConst, 'x.ts')[0]?.counted).toBe(true);
    const stored = `function prepare(db) {
      return {
        forgot: db.prepare(\`SELECT 1 FROM run r\`),
        kept: db.prepare(\`SELECT 1 FROM run r WHERE \${countedRun('r')}\`,
        ),
      };
    }`;
    expect(runJoins(stored, 'x.ts').map((j) => j.counted)).toEqual([false, true]);
  });
});
