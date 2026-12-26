// The limit state of an account, one look on every page that shows it: the launch dialog's targets and
// estimate, and the run board's queued runs. The state word is always written out, so two states that share a
// colour (NO-NEW and STALE) still read apart.
import type { AccountLimitView, LimitState, RunWait } from '@artscii/shared/limits';
import { usageText } from '@artscii/shared/limits';
import { formatTime } from '../../format.ts';
import './LimitState.css';

export function LimitBadge({ state }: { state: LimitState }) {
  return (
    <span className="limit-badge" data-state={state}>
      {state}
    </span>
  );
}

/** "resets 2026-11-27 13:00", or nothing when no reset is known. */
export function untilText(until: string | null, word = 'resets'): string {
  return until ? `${word} ${formatTime(until)}` : '';
}

/** The state badge with the usage and, when the account cannot take new runs, the reset time. */
export function LimitSummary({ limit }: { limit: AccountLimitView }) {
  const usage = usageText(limit);
  const reset = limit.state === 'OK' || limit.state === 'UNKNOWN' ? '' : untilText(limit.resetsAt);
  return (
    <span className="limit-summary" title={limit.reason}>
      <LimitBadge state={limit.state} />
      {usage ? <span className="limit-summary__usage">{usage}</span> : null}
      {reset ? <span className="limit-summary__reset">{reset}</span> : null}
    </span>
  );
}

const WAIT_LEAD: Record<RunWait['kind'], string> = {
  limit: 'Waits on the limit of',
  'daily-cap': 'Waits on the daily cap of',
  parallel: 'Waits for a free slot on',
};

/** Why a queued run waits, as one sentence, with the time it may start when the server knows it. */
export function waitText(wait: RunWait): string {
  const when = wait.until ? ` Starts ${formatTime(wait.until)} at the earliest.` : '';
  return `${WAIT_LEAD[wait.kind]} ${wait.accountLabel}: ${wait.reason}${when}`;
}

/** The board's note on a queued run: the badge, then the sentence. */
export function RunWaitNote({ wait }: { wait: RunWait }) {
  return (
    <div className="limit-wait" data-kind={wait.kind}>
      <LimitBadge state={wait.state} /> <span className="limit-wait__text">{waitText(wait)}</span>
    </div>
  );
}
