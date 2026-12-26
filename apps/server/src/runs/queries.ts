import { versionLabel, type Mode } from '@artscii/shared/prompts';
import type {
  Extraction,
  Family,
  HostKind,
  OutputDetail,
  OutputSource,
  Purpose,
  RunFlag,
  RunStatus,
  RunSummary,
  TargetInfo,
} from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { countedRun } from './counted.ts';
import { flagFromDb } from './prompt-version.ts';

interface TargetColumns {
  target_id: string;
  host_id: string;
  host_kind: HostKind;
  account_id: string | null;
  provider_instance_id: string | null;
  harness: string | null;
  model: string;
  family: Family;
  target_label: string;
}

const TARGET_COLUMNS = `
  t.id AS target_id, t.host_id, h.kind AS host_kind, t.account_id, t.provider_instance_id, t.harness,
  t.model, t.family, t.label AS target_label`;

function targetInfo(row: TargetColumns): TargetInfo {
  return {
    id: row.target_id,
    hostId: row.host_id,
    hostKind: row.host_kind,
    accountId: row.account_id,
    providerInstanceId: row.provider_instance_id,
    harness: row.harness,
    model: row.model,
    family: row.family,
    label: row.target_label,
  };
}

interface FlagColumns {
  flagged_at: string | null;
  flag_reason: string | null;
}

function runFlag(row: FlagColumns): RunFlag | null {
  return row.flagged_at === null ? null : { at: row.flagged_at, reason: row.flag_reason };
}

interface RunRow extends TargetColumns, FlagColumns {
  id: string;
  batch_id: string;
  created_at: string;
  slug: string;
  version: number;
  title: string;
  mode: Mode;
  web_allowed: number;
  subagents_allowed: number;
  solid_backing_allowed: number | null;
  purpose: Purpose;
  status: RunStatus;
  error: string | null;
  output_id: string | null;
  judged_output_id: string | null;
}

export function listRuns(
  db: Db,
  limit: number,
  { includeFlagged = false }: { includeFlagged?: boolean } = {},
): RunSummary[] {
  const rows = db
    .prepare<[number], RunRow>(
      `SELECT r.id, r.batch_id, r.created_at, p.slug, v.version, v.title, r.mode, r.web_allowed,
              r.subagents_allowed, r.solid_backing_allowed, r.purpose, r.status, r.error, r.flagged_at,
              r.flag_reason,
              ${TARGET_COLUMNS},
              (SELECT o.id FROM output o WHERE o.run_id = r.id AND o.round = 0
               ORDER BY o.created_at LIMIT 1) AS output_id,
              jr.output_id AS judged_output_id
       FROM run r
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       JOIN target t ON t.id = r.target_id
       JOIN host h ON h.id = t.host_id
       LEFT JOIN judge_run jr ON jr.run_id = r.id
       ${includeFlagged ? '' : `WHERE ${countedRun('r')}`}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ?`,
    )
    .all(limit);
  return rows.map((row) => ({
    id: row.id,
    batchId: row.batch_id,
    createdAt: row.created_at,
    promptLabel: versionLabel(row.slug, row.version),
    promptTitle: row.title,
    mode: row.mode,
    webAllowed: row.web_allowed === 1,
    subagentsAllowed: row.subagents_allowed === 1,
    solidBackingAllowed: flagFromDb(row.solid_backing_allowed),
    purpose: row.purpose,
    status: row.status,
    error: row.error,
    target: targetInfo(row),
    outputId: row.output_id,
    judgedOutputId: row.judged_output_id,
    flag: runFlag(row),
  }));
}

interface OutputRow extends TargetColumns, FlagColumns {
  id: string;
  run_id: string;
  turn_id: string;
  created_at: string;
  round: number;
  source: OutputSource;
  extraction: Extraction;
  warnings_json: string;
  sha256: string;
  bytes: number;
  slug: string;
  version: number;
  title: string;
  prompt_sha256: string;
  composed_sha256: string;
  mode: Mode;
  web_allowed: number;
  subagents_allowed: number;
  solid_backing_allowed: number | null;
}

export function getOutput(db: Db, outputId: string): OutputDetail | undefined {
  const row = db
    .prepare<[string], OutputRow>(
      `SELECT o.id, o.run_id, o.turn_id, o.created_at, o.round, o.source, o.extraction, o.warnings_json,
              o.sha256, o.bytes, p.slug, v.version, v.title, v.sha256 AS prompt_sha256,
              r.composed_sha256, r.mode, r.web_allowed, r.subagents_allowed, r.solid_backing_allowed,
              r.flagged_at,
              r.flag_reason, ${TARGET_COLUMNS}
       FROM output o
       JOIN run r ON r.id = o.run_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       JOIN target t ON t.id = r.target_id
       JOIN host h ON h.id = t.host_id
       WHERE o.id = ?`,
    )
    .get(outputId);
  if (!row) return undefined;
  return {
    id: row.id,
    runId: row.run_id,
    turnId: row.turn_id,
    createdAt: row.created_at,
    round: row.round,
    source: row.source,
    extraction: row.extraction,
    warnings: JSON.parse(row.warnings_json) as string[],
    sha256: row.sha256,
    bytes: row.bytes,
    promptLabel: versionLabel(row.slug, row.version),
    promptTitle: row.title,
    promptSha256: row.prompt_sha256,
    composedSha256: row.composed_sha256,
    mode: row.mode,
    webAllowed: row.web_allowed === 1,
    subagentsAllowed: row.subagents_allowed === 1,
    solidBackingAllowed: flagFromDb(row.solid_backing_allowed),
    target: targetInfo(row),
    runFlag: runFlag(row),
  };
}

interface RunFlagTarget extends FlagColumns {
  host_kind: HostKind;
}

export type SetRunFlagResult =
  | { kind: 'ok'; flag: RunFlag | null }
  | { kind: 'not-found' }
  | { kind: 'not-manual'; hostKind: HostKind };

/**
 * Sets or clears the "entered by mistake" flag. Only an update of two columns: no row or file is deleted, so
 * the flag can be undone. Flagging a flagged run keeps the first time and reason, so a double click or a retry
 * does not move the date; undo first to change the reason.
 */
export function setRunFlag(
  db: Db,
  runId: string,
  change: { flagged: true; reason: string | null } | { flagged: false },
  now: Date = new Date(),
): SetRunFlagResult {
  const row = db
    .prepare<[string], RunFlagTarget>(
      `SELECT r.flagged_at, r.flag_reason, h.kind AS host_kind
       FROM run r
       JOIN target t ON t.id = r.target_id
       JOIN host h ON h.id = t.host_id
       WHERE r.id = ?`,
    )
    .get(runId);
  if (!row) return { kind: 'not-found' };
  // The flag is limited to manual runs for now; whether T3 runs get it is an open question.
  if (row.host_kind !== 'manual') return { kind: 'not-manual', hostKind: row.host_kind };
  if (change.flagged) {
    if (row.flagged_at !== null) return { kind: 'ok', flag: runFlag(row) };
    const flag: RunFlag = { at: now.toISOString(), reason: change.reason };
    db.prepare('UPDATE run SET flagged_at = ?, flag_reason = ? WHERE id = ?').run(
      flag.at,
      flag.reason,
      runId,
    );
    return { kind: 'ok', flag };
  }
  db.prepare('UPDATE run SET flagged_at = NULL, flag_reason = NULL WHERE id = ?').run(runId);
  return { kind: 'ok', flag: null };
}
