import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TURN_JOB_KINDS, type AccountLimit } from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import { createFakeClock, type FakeClock } from '../jobs/fake-clock.ts';
import { claimFollowUp } from '../followups/worker.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb, runPayload } from '../jobs/test-helpers.ts';
import { writeGlobalLayer } from '../settings/store.ts';
import { createLimitGate, type LimitGate } from './gate.ts';
import { currentReadings, limitHistory, recordLimits } from './store.ts';

const MIN = 60_000;
const KEY_FOUR = 'a'.repeat(64);
const FALLBACK_LABELS = new Map([
  ['k-2', 'Claude 3'],
  ['k-ag', 'Antigravity'],
  ['k-3', 'Claude 2'],
]);

function limit(
  accountKey: string,
  instances: string[],
  fiveHour: number | null,
  week: number | null,
  checkedAt: string | null,
): Omit<AccountLimit, 'hostId'> {
  return {
    accountKey,
    providerInstanceIds: instances,
    checkedAt,
    fiveHour:
      fiveHour === null ? null : { usedPercent: fiveHour, resetsAt: '2026-11-26T13:00:00.000Z' },
    week: week === null ? null : { usedPercent: week, resetsAt: '2026-11-30T08:00:00.000Z' },
    unavailable: fiveHour === null && week === null ? 'unsupported' : null,
  };
}

describe('limit gate', () => {
  let db: Db;
  let cleanup: () => void;
  let clock: FakeClock;
  let gate: LimitGate;
  let queue: JobQueue;
  let n = 0;

  const at = (minutesAgo: number) =>
    new Date(clock.now().getTime() - minutesAgo * MIN).toISOString();
  const report = (hostId: string, limits: Omit<AccountLimit, 'hostId'>[]) =>
    recordLimits(
      db,
      hostId,
      limits.map((l) => ({ hostId, ...l })),
      clock.now(),
    );
  // A millisecond apart, so the queue order (created_at, id) is the order of the calls.
  const enqueue = (hostId: string, providerInstanceId: string, model = 'claude-opus-5-5') => {
    const id = queue.enqueueRun(
      runPayload({
        runId: `run-${++n}`,
        hostId,
        target: { providerInstanceId, model, options: {} },
      }),
    );
    clock.advance(1);
    return id;
  };

  const seedRun = (runId: string, providerInstanceId: string, model = 'claude-opus-5-5') => {
    // The gate reads only run.target_id and the target's placement; the rest of the chain is left out.
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO target (id, host_id, provider_instance_id, model, family, label, created_at)
       VALUES (?, 'notebook', ?, ?, 'claude', ?, ?)`,
    ).run(`t-${runId}`, providerInstanceId, model, providerInstanceId, at(0));
    db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed,
                        subagents_allowed, composed_sha256, status, created_at)
       VALUES (?, 'b', 'pv', ?, 'generate', 'agentic', 0, 0, ?, 'done', ?)`,
    ).run(runId, `t-${runId}`, 'f'.repeat(64), at(0));
    db.pragma('foreign_keys = ON');
  };
  // A real follow-up payload: run and host, no target.
  const followUp = (runId: string, ordinal = 2) => {
    queue.enqueue('followup', {
      runId,
      hostId: 'notebook',
      threadId: `thread-${runId}`,
      ordinal,
      parentOutputId: `out-${runId}`,
      parentRound: ordinal - 2,
      text: 'make it bloom slower',
      message: 'make it bloom slower\n\nfooter',
      footerVersion: 1,
    });
    clock.advance(1);
  };

  beforeEach(() => {
    n = 0;
    ({ db, cleanup } = migratedTestDb('artscii-limits-'));
    clock = createFakeClock();
    gate = createLimitGate({ db, now: clock.now, fallbackLabels: FALLBACK_LABELS });
    queue = createJobQueue({ db, now: clock.now, admission: gate });
    db.prepare(
      `INSERT INTO account (id, key_hash, label, label_source, kind, max_parallel, created_at, updated_at)
       VALUES ('acct-4', ?, 'Claude 4', 'user', 'subscription', 1, ?, ?)`,
    ).run(KEY_FOUR, at(0), at(0));
    report('notebook', [
      limit(KEY_FOUR, ['claudeAgent'], 42, 71, at(2)),
      limit('k-2', ['claudeAgent_claude_2'], 93, 55, at(2)),
      limit('k-ag', ['antigravity'], null, null, null),
    ]);
    // The same Claude 4 subscription on studio under another instance id; Claude 2 there with old data.
    report('studio', [
      limit(KEY_FOUR, ['claudeAgent_claude_4'], 42, 71, at(3)),
      limit('k-3', ['claudeAgent_claude_3'], 30, 40, at(40)),
    ]);
  });
  afterEach(() => cleanup());

  it('lists every reported account with its state, merged across hosts', () => {
    const accounts = gate.accounts();
    expect(accounts.map((a) => [a.accountLabel, a.state, a.hosts])).toEqual([
      ['Antigravity', 'UNKNOWN', ['notebook']],
      ['Claude 2', 'STALE', ['studio']],
      ['Claude 3', 'SAVE', ['notebook']],
      ['Claude 4', 'OK', ['notebook', 'studio']],
    ]);
    const accountThree = accounts.find((a) => a.accountLabel === 'Claude 3')!;
    expect(accountThree.reason).toBe('5 h at 93 % (SAVE from 90 %).');
    expect(accountThree.resetsAt).toBe('2026-11-26T13:00:00.000Z');
    // The JSON a browser gets never carries an account key.
    expect(JSON.stringify(accounts)).not.toContain(KEY_FOUR);
  });

  it('starts a run on an OK account, and skips a held one without blocking the queue behind it', () => {
    const accountThree = enqueue('notebook', 'claudeAgent_claude_2');
    const accountFour = enqueue('notebook', 'claudeAgent');
    const claimed = queue.claimRun('runner', 'notebook');
    expect(claimed?.jobId).toBe(accountFour);
    expect(queue.get(accountThree)?.status).toBe('queued');
    // Claude 4 now runs its one turn, Claude 3 is SAVE: nothing else starts.
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
  });

  it('holds NO-NEW and STALE accounts and lets them start once the data says OK', () => {
    const accountTwo = enqueue('studio', 'claudeAgent_claude_3');
    expect(queue.claimRun('runner', 'studio')).toBeNull();
    expect(gate.waits().get('run-1')).toMatchObject({
      kind: 'limit',
      state: 'STALE',
      accountLabel: 'Claude 2',
    });

    report('studio', [
      limit(KEY_FOUR, ['claudeAgent_claude_4'], 42, 71, at(0)),
      limit('k-3', ['claudeAgent_claude_3'], 61, 40, at(0)),
    ]);
    expect(queue.claimRun('runner', 'studio')).toBeNull();
    expect(gate.waits().get('run-1')).toMatchObject({
      state: 'NO-NEW',
      reason: '5 h at 61 % (NO-NEW from 60 %).',
      until: '2026-11-26T13:00:00.000Z',
    });

    report('studio', [limit('k-3', ['claudeAgent_claude_3'], 12, 40, at(0))]);
    expect(queue.claimRun('runner', 'studio')?.jobId).toBe(accountTwo);
  });

  it('takes the thresholds from the settings', () => {
    enqueue('notebook', 'claudeAgent');
    writeGlobalLayer(db, { 'limits.noNew5hPct': 40, 'limits.save5hPct': 95 }, at(0));
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
    expect(gate.waits().get('run-1')?.reason).toBe('5 h at 42 % (NO-NEW from 40 %).');
    writeGlobalLayer(db, {}, at(0));
    expect(queue.claimRun('runner', 'notebook')).not.toBeNull();
  });

  it('counts max_parallel per account across hosts', () => {
    enqueue('notebook', 'claudeAgent');
    enqueue('studio', 'claudeAgent_claude_4');
    expect(queue.claimRun('runner-notebook', 'notebook')).not.toBeNull();
    // The same subscription, another host and instance id: its one slot is taken.
    expect(queue.claimRun('runner-studio', 'studio')).toBeNull();
    expect(gate.waits().get('run-2')).toMatchObject({
      kind: 'parallel',
      accountLabel: 'Claude 4',
      reason: 'Claude 4 already runs 1 turn (max 1 at a time, across hosts).',
    });

    db.prepare('UPDATE account SET max_parallel = 2 WHERE id = ?').run('acct-4');
    expect(queue.claimRun('runner-studio', 'studio')).not.toBeNull();
    expect(gate.accounts().find((a) => a.accountLabel === 'Claude 4')).toMatchObject({
      maxParallel: 2,
      running: 2,
    });
  });

  it('frees the slot when the running job ends', () => {
    enqueue('notebook', 'claudeAgent');
    const second = enqueue('notebook', 'claudeAgent');
    const first = queue.claimRun('runner', 'notebook')!;
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
    queue.complete(first.jobId, 'runner');
    expect(queue.claimRun('runner', 'notebook')?.jobId).toBe(second);
  });

  it('caps UNKNOWN accounts per target in 24 h, counting each started job once', () => {
    writeGlobalLayer(db, { 'limits.unknownDailyCap': 2 }, at(0));
    for (let i = 0; i < 4; i++) enqueue('notebook', 'antigravity', 'gemini-4-neon');
    enqueue('notebook', 'antigravity', 'claude-opus-5-5');
    db.prepare('UPDATE account SET max_parallel = 1').run();

    // Each run ends before the next starts, so only the cap holds them back.
    const first = queue.claimRun('runner', 'notebook')!;
    // A release and re-claim is the same started job, not a second one.
    queue.release(first.jobId, 'runner', 'T3 restarted');
    const again = queue.claimRun('runner', 'notebook')!;
    expect(again.jobId).toBe(first.jobId);
    queue.complete(again.jobId, 'runner');
    clock.advance(MIN);
    queue.complete(queue.claimRun('runner', 'notebook')!.jobId, 'runner');

    // Two gemini runs started: the cap of 2 holds the other two, and the other model on the account starts.
    const next = queue.claimRun('runner', 'notebook');
    expect(next?.target.model).toBe('claude-opus-5-5');
    queue.complete(next!.jobId, 'runner');
    const wait = gate.waits().get('run-3');
    expect(wait).toMatchObject({
      kind: 'daily-cap',
      state: 'UNKNOWN',
      accountLabel: 'Antigravity',
    });
    expect(wait?.reason).toContain('2 turns of gemini-4-neon on notebook in the last 24 h (cap 2)');
    // The first counted turn leaves the 24 h window one day after it started.
    expect(wait?.until).toBe('2026-11-27T10:00:00.005Z');

    clock.advance(24 * 60 * MIN - MIN + 1);
    expect(queue.claimRun('runner', 'notebook')?.target.model).toBe('gemini-4-neon');
  });

  it('caps UNKNOWN accounts in turns: a run with two follow-ups is three turns, and a turn leaves after 24 h', () => {
    writeGlobalLayer(db, { 'limits.unknownDailyCap': 3 }, at(0));
    const day = 24 * 60 * MIN;
    seedRun('run-ag', 'antigravity', 'gemini-4-neon');
    queue.enqueueRun(
      runPayload({
        runId: 'run-ag',
        hostId: 'notebook',
        target: { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: {} },
      }),
    );
    // The worker turn, then two follow-ups an hour apart, each finished before the next.
    const firstTurnAt = clock.now().getTime();
    queue.complete(queue.claimRun('runner', 'notebook')!.jobId, 'runner');
    for (const ordinal of [2, 3]) {
      clock.advance(60 * MIN);
      followUp('run-ag', ordinal);
      queue.complete(claimFollowUp(queue, 'runner', 'notebook')!.jobId, 'runner');
    }

    // Three turns of one run reach the cap of 3: a new run on the target and the run's next follow-up wait.
    enqueue('notebook', 'antigravity', 'gemini-4-neon');
    followUp('run-ag', 4);
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
    expect(claimFollowUp(queue, 'runner', 'notebook')).toBeNull();
    const wait = gate.waits().get('run-1');
    expect(wait).toMatchObject({
      kind: 'daily-cap',
      state: 'UNKNOWN',
      accountLabel: 'Antigravity',
    });
    expect(wait?.reason).toBe(
      'no limit data, and 3 turns of gemini-4-neon on notebook in the last 24 h (cap 3).',
    );
    // The wait ends when the oldest counted turn, the worker turn, leaves the window.
    expect(wait?.until).toBe(new Date(firstTurnAt + day).toISOString());

    // One millisecond before that, all three still count; at it, the worker turn drops out and one turn starts.
    clock.advance(firstTurnAt + day - 1 - clock.now().getTime());
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
    clock.advance(1);
    expect(queue.claimRun('runner', 'notebook')?.target.model).toBe('gemini-4-neon');
    // That new turn fills the cap again, so the follow-up waits for the first follow-up to leave.
    expect(claimFollowUp(queue, 'runner', 'notebook')).toBeNull();
    // followUp() moves the clock 1 ms after queueing, so the first follow-up started at 60 min + 1 ms.
    expect(gate.waits().get('run-ag')?.until).toBe(
      new Date(firstTurnAt + 60 * MIN + 1 + day).toISOString(),
    );
  });

  // A cap lowered below the turns already counted. Five gemini turns an hour apart, each finished before the
  // next, then the cap drops; the wait ends when count − cap + 1 turns have left the window, not the oldest one.
  describe('a daily cap lowered below the counted turns', () => {
    const day = 24 * 60 * MIN;
    let turnAt: number[];

    beforeEach(() => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 30 }, at(0));
      turnAt = [];
      for (let i = 0; i < 5; i++) {
        if (i > 0) clock.advance(60 * MIN);
        enqueue('notebook', 'antigravity', 'gemini-4-neon');
        turnAt.push(clock.now().getTime());
        queue.complete(queue.claimRun('runner', 'notebook')!.jobId, 'runner');
      }
      enqueue('notebook', 'antigravity', 'gemini-4-neon');
    });

    // Held one millisecond before `until`, admitted at it: the shown time is when the gate admits the run.
    const expectAdmittedAt = (until: number) => {
      clock.advance(until - 1 - clock.now().getTime());
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      clock.advance(1);
      expect(queue.claimRun('runner', 'notebook')?.target.model).toBe('gemini-4-neon');
    };

    it('lowered by one: the second oldest turn leaving starts the run', () => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 4 }, at(0));
      const wait = gate.waits().get('run-6');
      expect(wait?.reason).toBe(
        'no limit data, and 5 turns of gemini-4-neon on notebook in the last 24 h (cap 4).',
      );
      expect(wait?.until).toBe(new Date(turnAt[1]! + day).toISOString());
      expectAdmittedAt(turnAt[1]! + day);
    });

    it('lowered far below: the newest turn leaving starts the run', () => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 1 }, at(0));
      const wait = gate.waits().get('run-6');
      expect(wait?.reason).toContain(
        '5 turns of gemini-4-neon on notebook in the last 24 h (cap 1)',
      );
      expect(wait?.until).toBe(new Date(turnAt[4]! + day).toISOString());
      // The waits shown on the way there move forward as turns leave, and never promise an earlier start.
      clock.advance(turnAt[2]! + day - clock.now().getTime());
      expect(gate.waits().get('run-6')?.until).toBe(new Date(turnAt[4]! + day).toISOString());
      expectAdmittedAt(turnAt[4]! + day);
    });

    it('lowered to 0: no start time, and the reason says the cap holds every turn', () => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 0 }, at(0));
      expect(gate.waits().get('run-6')).toMatchObject({
        kind: 'daily-cap',
        reason:
          'no limit data, and the daily turn cap is 0, so no turn of gemini-4-neon on notebook starts until the cap is raised in settings.',
        until: null,
      });
      // Every counted turn has left the window, and the run still does not start.
      clock.advance(turnAt[4]! + 2 * day - clock.now().getTime());
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      expect(gate.waits().get('run-6')?.until).toBeNull();
    });
  });

  // Several runs held on one capped target. Each that starts adds a turn, so the k-th waits for the k-th slot:
  // the (N − C + k)-th oldest turn plus 24 h, and past the turns in the window, an earlier held run's start + 24 h.
  describe('several runs held at the daily cap of one target', () => {
    const day = 24 * 60 * MIN;
    const GEMINI = 'gemini-4-neon';
    let turnAt: number[];

    // `count` turns of a model an hour apart, each finished before the next, under a cap that lets them all start.
    const spendTurns = (count: number, model = GEMINI) => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 1000 }, at(0));
      for (let i = 0; i < count; i++) {
        if (i > 0) clock.advance(60 * MIN);
        enqueue('notebook', 'antigravity', model);
        turnAt.push(clock.now().getTime());
        queue.complete(queue.claimRun('runner', 'notebook')!.jobId, 'runner');
      }
    };
    const iso = (ms: number) => new Date(ms).toISOString();
    const untils = (runIds: string[]) => runIds.map((id) => gate.waits().get(id)?.until ?? null);
    // Each shown time is when the gate admits that run: held 1 ms before, started at it (and finished at once, so
    // only the cap holds the next one back).
    const expectStartsAt = (times: number[]) => {
      for (const time of times) {
        clock.advance(time - 1 - clock.now().getTime());
        expect(queue.claimRun('runner', 'notebook')).toBeNull();
        clock.advance(1);
        const claimed = queue.claimRun('runner', 'notebook');
        expect(claimed?.target.model).toBe(GEMINI);
        queue.complete(claimed!.jobId, 'runner');
      }
    };

    beforeEach(() => {
      turnAt = [];
    });

    it('N = C: the k-th held run waits for the k-th oldest turn, then for the held runs ahead of it (k > C)', () => {
      spendTurns(2);
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 2 }, at(0));
      for (let i = 0; i < 4; i++) enqueue('notebook', 'antigravity', GEMINI);
      const held = ['run-3', 'run-4', 'run-5', 'run-6'];
      const expected = [
        turnAt[0]! + day,
        turnAt[1]! + day,
        // k > C: the slot frees when the 1st and 2nd held runs' own turns leave.
        turnAt[0]! + 2 * day,
        turnAt[1]! + 2 * day,
      ];
      expect(untils(held)).toEqual(expected.map(iso));
      // The reason counts only the turns in the window, never the held runs' future ones.
      for (const id of held) {
        expect(gate.waits().get(id)?.reason).toBe(
          'no limit data, and 2 turns of gemini-4-neon on notebook in the last 24 h (cap 2).',
        );
      }
      expectStartsAt(expected);
    });

    it('cap lowered below the count: the k-th held run waits for the (N − C + k)-th oldest turn', () => {
      spendTurns(5);
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 2 }, at(0));
      for (let i = 0; i < 3; i++) enqueue('notebook', 'antigravity', GEMINI);
      const expected = [turnAt[3]! + day, turnAt[4]! + day, turnAt[3]! + 2 * day];
      expect(untils(['run-6', 'run-7', 'run-8'])).toEqual(expected.map(iso));
      expect(gate.waits().get('run-8')?.reason).toContain(
        '5 turns of gemini-4-neon on notebook in the last 24 h (cap 2)',
      );
      // On the way, as the turns before them leave, the shown times stay put.
      clock.advance(turnAt[2]! + day - clock.now().getTime());
      expect(untils(['run-6', 'run-7', 'run-8'])).toEqual(expected.map(iso));
      expectStartsAt(expected);
    });

    it('N < C: the queued runs that fit start now, and the ones after them wait in turn', () => {
      spendTurns(1);
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 3 }, at(0));
      // Enough slots that only the cap holds runs back: an account row needs a hashed key, so notebook reports one.
      const keyAg = 'b'.repeat(64);
      report('notebook', [limit(keyAg, ['antigravity'], null, null, null)]);
      db.prepare(
        `INSERT INTO account (id, key_hash, label, label_source, kind, max_parallel, created_at, updated_at)
         VALUES ('acct-ag', ?, 'Antigravity', 'user', 'subscription', 10, ?, ?)`,
      ).run(keyAg, at(0), at(0));
      for (let i = 0; i < 4; i++) enqueue('notebook', 'antigravity', GEMINI);
      const now = clock.now().getTime();
      const waits = gate.waits();
      // run-2 and run-3 fit under the cap, so the simulation starts them now; they count in the window from now on.
      expect(waits.has('run-2')).toBe(false);
      expect(waits.has('run-3')).toBe(false);
      expect(untils(['run-4', 'run-5'])).toEqual([iso(turnAt[0]! + day), iso(now + day)]);
      expect(waits.get('run-5')?.reason).toBe(
        'no limit data, and 3 turns of gemini-4-neon on notebook in the last 24 h (cap 3).',
      );
    });

    it('two targets on one account keep their own turns and their own held runs', () => {
      spendTurns(2);
      spendTurns(1, 'claude-opus-5-5');
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 1 }, at(0));
      enqueue('notebook', 'antigravity', GEMINI); // run-4
      enqueue('notebook', 'antigravity', 'claude-opus-5-5'); // run-5
      enqueue('notebook', 'antigravity', GEMINI); // run-6
      enqueue('notebook', 'antigravity', 'claude-opus-5-5'); // run-7
      expect(untils(['run-4', 'run-6'])).toEqual([turnAt[1]! + day, turnAt[1]! + 2 * day].map(iso));
      expect(untils(['run-5', 'run-7'])).toEqual([turnAt[2]! + day, turnAt[2]! + 2 * day].map(iso));
      expect(gate.waits().get('run-7')?.reason).toContain(
        '1 turn of claude-opus-5-5 on notebook in the last 24 h (cap 1)',
      );
    });

    it('a held run that starts swaps its projected turn for a real one; a raised cap moves the rest up', () => {
      spendTurns(2);
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 2 }, at(0));
      for (let i = 0; i < 3; i++) enqueue('notebook', 'antigravity', GEMINI);
      const expected = [turnAt[0]! + day, turnAt[1]! + day, turnAt[0]! + 2 * day];
      expect(untils(['run-3', 'run-4', 'run-5'])).toEqual(expected.map(iso));
      expectStartsAt([expected[0]!]);
      // run-3's real turn now holds the place its projected one held: no time moves, and it is counted once.
      expect(untils(['run-4', 'run-5'])).toEqual(expected.slice(1).map(iso));
      expect(gate.waits().get('run-5')?.reason).toBe(
        'no limit data, and 2 turns of gemini-4-neon on notebook in the last 24 h (cap 2).',
      );
      // Cap 3: run-4 fits now, so run-5 is the first held run and waits only for the oldest turn left.
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 3 }, at(0));
      const waits = gate.waits();
      expect(waits.has('run-4')).toBe(false);
      expect(waits.get('run-5')?.until).toBe(iso(turnAt[1]! + day));
    });

    it('cap 0: no held run shows a time', () => {
      spendTurns(2);
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 0 }, at(0));
      for (let i = 0; i < 3; i++) enqueue('notebook', 'antigravity', GEMINI);
      expect(untils(['run-3', 'run-4', 'run-5'])).toEqual([null, null, null]);
    });
  });

  it('simulates the queue for the board: the first queued run takes the slot, the next ones wait for it', () => {
    enqueue('notebook', 'claudeAgent');
    enqueue('notebook', 'claudeAgent');
    enqueue('notebook', 'claudeAgent_claude_2');
    const waits = gate.waits();
    expect(waits.has('run-1')).toBe(false);
    expect(waits.get('run-2')?.kind).toBe('parallel');
    expect(waits.get('run-3')).toMatchObject({
      kind: 'limit',
      state: 'SAVE',
      accountLabel: 'Claude 3',
    });
  });

  it('pauses a loop before its next round only in SAVE', () => {
    expect(
      gate.loopRound({ hostId: 'notebook', providerInstanceId: 'claudeAgent_claude_2' }),
    ).toMatchObject({
      state: 'SAVE',
      until: '2026-11-26T13:00:00.000Z',
    });
    expect(gate.loopRound({ hostId: 'notebook', providerInstanceId: 'claudeAgent' })).toBeNull();
    expect(
      gate.loopRound({ hostId: 'studio', providerInstanceId: 'claudeAgent_claude_3' }),
    ).toBeNull();
  });

  it('estimates which turns of a launch would wait', () => {
    writeGlobalLayer(db, { 'limits.unknownDailyCap': 3 }, at(0));
    const rows = gate.estimate([
      { hostId: 'notebook', providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5', turns: 3 },
      {
        hostId: 'notebook',
        providerInstanceId: 'claudeAgent_claude_2',
        model: 'claude-opus-5-5',
        turns: 2,
      },
      { hostId: 'notebook', providerInstanceId: 'antigravity', model: 'gemini-4-neon', turns: 5 },
    ]);
    // Claude 4: a full slot is not waiting; the three run one after the other.
    expect(
      rows.map((r) => [r.limit.accountLabel, r.limit.state, r.waiting, r.wait?.kind ?? null]),
    ).toEqual([
      ['Claude 4', 'OK', 0, null],
      ['Claude 3', 'SAVE', 2, 'limit'],
      ['Antigravity', 'UNKNOWN', 2, 'daily-cap'],
    ]);
  });

  it('names an account by its row, a fallback label or a placeholder', () => {
    report('elsewhere', [limit('k-unnamed', ['claudeAgent_x'], 1, 1, at(0))]);
    const labels = gate.accounts().map((a) => a.accountLabel);
    expect(labels).toContain('Claude 4');
    expect(labels).toContain('? claudeAgent_x on elsewhere');
    expect(gate.limitFor('notebook', 'claudeAgent', KEY_FOUR)?.accountLabel).toBe('Claude 4');
    expect(gate.limitFor('notebook', 'nothing-here', null)).toBeNull();
  });

  it('holds a run on an instance no runner reported as UNKNOWN, under the cap', () => {
    writeGlobalLayer(db, { 'limits.unknownDailyCap': 0 }, at(0));
    enqueue('notebook', 'brandNewInstance');
    expect(queue.claimRun('runner', 'notebook')).toBeNull();
    expect(gate.waits().get('run-1')).toMatchObject({
      kind: 'daily-cap',
      accountLabel: '? brandNewInstance on notebook',
      reason:
        'no limit data, and the daily turn cap is 0, so no turn of claude-opus-5-5 on notebook starts until the cap is raised in settings.',
      until: null,
    });
  });

  it('holds a follow-up on a SAVE account, placing it through its run, and counts it toward max_parallel', () => {
    expect(TURN_JOB_KINDS).toContain('followup');
    seedRun('run-accountThree', 'claudeAgent_claude_2');
    seedRun('run-accountFour', 'claudeAgent');
    followUp('run-accountThree');
    followUp('run-accountFour');
    // The T3 runner's follow-up claim: Claude 3 is SAVE, so its follow-up waits, and Claude 4's behind it starts and takes
    // Claude 4's one slot.
    expect(claimFollowUp(queue, 'runner', 'notebook')).toMatchObject({ runId: 'run-accountFour' });
    expect(claimFollowUp(queue, 'runner', 'notebook')).toBeNull();
    expect(gate.waits().get('run-accountThree')).toMatchObject({
      kind: 'limit',
      state: 'SAVE',
      accountLabel: 'Claude 3',
    });
    // The running follow-up counts against Claude 4 across hosts, so a run job of Claude 4 on studio waits for the slot.
    queue.enqueueRun(
      runPayload({
        runId: 'run-t3',
        hostId: 'studio',
        target: {
          providerInstanceId: 'claudeAgent_claude_4',
          model: 'claude-opus-5-5',
          options: {},
        },
      }),
    );
    expect(queue.claimRun('runner-studio', 'studio')).toBeNull();
    expect(gate.waits().get('run-t3')).toMatchObject({
      kind: 'parallel',
      accountLabel: 'Claude 4',
    });
    expect(gate.accounts().find((a) => a.accountLabel === 'Claude 4')?.running).toBe(1);
  });

  it('lets other job kinds through', () => {
    queue.enqueue('capture', { outputId: 'x' });
    db.prepare('UPDATE account SET max_parallel = 1').run();
    expect(queue.claim('runner', { kinds: ['capture'] })?.kind).toBe('capture');
  });

  describe('Start anyway', () => {
    // An open override on a job, as limits/override.ts writes it after its own checks.
    const override = (jobId: string, runId: string, state: 'NO-NEW' | 'STALE' = 'NO-NEW') =>
      db
        .prepare(
          `INSERT INTO job_limit_override (id, job_id, run_id, set_at, set_by, state, account_label, reason)
           VALUES (?, ?, ?, ?, 'local', ?, 'Claude 4', 'held')`,
        )
        .run(`o-${jobId}`, jobId, runId, at(0), state);
    const row = (jobId: string) =>
      db
        .prepare<[string], { used_at: string | null; passed_state: string | null }>(
          'SELECT used_at, passed_state FROM job_limit_override WHERE job_id = ?',
        )
        .all(jobId);
    // Claude 4 at 42 % in its 5 h window: NO-NEW from 40 %, SAVE stays at its default.
    const fourNoNew = () => writeGlobalLayer(db, { 'limits.noNew5hPct': 40 }, at(0));

    it('lets the one job past NO-NEW once, while the other runs of the account stay queued', () => {
      fourNoNew();
      const first = enqueue('notebook', 'claudeAgent');
      const second = enqueue('notebook', 'claudeAgent');
      override(second, 'run-2');
      expect(gate.waits().get('run-1')).toMatchObject({ kind: 'limit', state: 'NO-NEW' });
      expect(gate.waits().has('run-2')).toBe(false);

      expect(queue.claimRun('runner', 'notebook')?.jobId).toBe(second);
      expect(queue.get(first)?.status).toBe('queued');
      expect(row(second)).toEqual([{ used_at: at(0), passed_state: 'NO-NEW' }]);
      // Consumed: nothing else of Claude 4 starts, and the first run still waits on NO-NEW.
      queue.complete(second, 'runner');
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      expect(gate.waits().get('run-1')).toMatchObject({ kind: 'limit', state: 'NO-NEW' });
    });

    it('lets a job past STALE', () => {
      const accountTwo = enqueue('studio', 'claudeAgent_claude_3');
      override(accountTwo, 'run-1', 'STALE');
      expect(queue.claimRun('runner', 'studio')?.jobId).toBe(accountTwo);
      expect(row(accountTwo)).toEqual([{ used_at: at(0), passed_state: 'STALE' }]);
    });

    it('never passes SAVE, and keeps the override open', () => {
      const accountThree = enqueue('notebook', 'claudeAgent_claude_2');
      override(accountThree, 'run-1');
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      expect(gate.waits().get('run-1')).toMatchObject({ kind: 'limit', state: 'SAVE' });
      expect(row(accountThree)).toEqual([{ used_at: null, passed_state: null }]);
    });

    it("still holds the account's max_parallel", () => {
      fourNoNew();
      const a = enqueue('notebook', 'claudeAgent');
      const b = enqueue('studio', 'claudeAgent_claude_4');
      override(a, 'run-1');
      override(b, 'run-2');
      expect(queue.claimRun('runner-notebook', 'notebook')?.jobId).toBe(a);
      // The same Claude 4 subscription on studio: its one slot is taken, override or not.
      expect(queue.claimRun('runner-studio', 'studio')).toBeNull();
      expect(gate.waits().get('run-2')).toMatchObject({
        kind: 'parallel',
        accountLabel: 'Claude 4',
      });
      expect(row(b)).toEqual([{ used_at: null, passed_state: null }]);
    });

    it('does not lift the UNKNOWN daily cap', () => {
      writeGlobalLayer(db, { 'limits.unknownDailyCap': 0 }, at(0));
      const ag = enqueue('notebook', 'antigravity', 'gemini-4-neon');
      override(ag, 'run-1');
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      expect(gate.waits().get('run-1')).toMatchObject({ kind: 'daily-cap' });
    });

    it('is one-shot: a job given back to the queue waits on the gate again', () => {
      fourNoNew();
      const job = enqueue('notebook', 'claudeAgent');
      override(job, 'run-1');
      expect(queue.claimRun('runner', 'notebook')?.jobId).toBe(job);
      expect(queue.release(job, 'runner', 'T3 stopped answering').ok).toBe(true);
      expect(queue.get(job)?.status).toBe('queued');
      expect(queue.claimRun('runner', 'notebook')).toBeNull();
      expect(gate.waits().get('run-1')).toMatchObject({ kind: 'limit', state: 'NO-NEW' });
    });

    it('is consumed without a mark when the account was no longer held', () => {
      const job = enqueue('notebook', 'claudeAgent');
      override(job, 'run-1');
      expect(queue.claimRun('runner', 'notebook')?.jobId).toBe(job);
      expect(row(job)).toEqual([{ used_at: at(0), passed_state: null }]);
    });
  });
});

describe('limit readings store', () => {
  let db: Db;
  let cleanup: () => void;
  beforeEach(() => {
    ({ db, cleanup } = migratedTestDb('artscii-limits-'));
  });
  afterEach(() => cleanup());

  const reading = (pct: number, checkedAt: string): AccountLimit => ({
    hostId: 'notebook',
    accountKey: KEY_FOUR,
    providerInstanceIds: ['claudeAgent'],
    checkedAt,
    fiveHour: { usedPercent: pct, resetsAt: '2026-11-26T13:00:00.000Z' },
    week: null,
    unavailable: null,
  });

  it('adds a row per change and only moves the times of an unchanged reading', () => {
    expect(
      recordLimits(
        db,
        'notebook',
        [reading(40, '2026-11-26T10:00:00.000Z')],
        new Date('2026-11-26T10:00:30Z'),
      ),
    ).toEqual({ added: 1, touched: 0 });
    expect(
      recordLimits(
        db,
        'notebook',
        [reading(40, '2026-11-26T10:05:00.000Z')],
        new Date('2026-11-26T10:05:30Z'),
      ),
    ).toEqual({ added: 0, touched: 1 });
    expect(
      recordLimits(
        db,
        'notebook',
        [reading(43, '2026-11-26T10:10:00.000Z')],
        new Date('2026-11-26T10:10:30Z'),
      ),
    ).toEqual({ added: 1, touched: 0 });

    const history = limitHistory(db, KEY_FOUR);
    expect(history.map((h) => [h.fiveHour?.usedPercent, h.checkedAt])).toEqual([
      [40, '2026-11-26T10:05:00.000Z'],
      [43, '2026-11-26T10:10:00.000Z'],
    ]);
    expect(currentReadings(db)).toHaveLength(1);
    expect(currentReadings(db)[0]?.fiveHour?.usedPercent).toBe(43);
  });

  it('keeps only the accounts of each host latest report as current', () => {
    const other: AccountLimit = {
      ...reading(5, '2026-11-26T10:00:00.000Z'),
      accountKey: 'k-other',
    };
    recordLimits(
      db,
      'notebook',
      [reading(40, '2026-11-26T10:00:00.000Z'), other],
      new Date('2026-11-26T10:00:30Z'),
    );
    recordLimits(
      db,
      'notebook',
      [reading(40, '2026-11-26T10:01:00.000Z')],
      new Date('2026-11-26T10:01:30Z'),
    );
    expect(currentReadings(db).map((r) => r.accountKey)).toEqual([KEY_FOUR]);
  });

  it('stores a percentage the column can hold', () => {
    recordLimits(
      db,
      'notebook',
      [reading(101.6, '2026-11-26T10:00:00.000Z')],
      new Date('2026-11-26T10:00:30Z'),
    );
    expect(currentReadings(db)[0]?.fiveHour?.usedPercent).toBe(100);
  });
});
