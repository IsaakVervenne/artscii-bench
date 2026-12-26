import { useState } from 'react';
import {
  RUN_FLAG_REASON_MAX,
  runFlagApiPath,
  type HostKind,
  type RunFlag,
  type RunFlagRequest,
  type RunFlagResponse,
} from '@artscii/shared/runs';
import { errorText, postJson, SERVER_DOWN } from '../../api.ts';
import { formatTime } from '../../format.ts';

interface Props {
  runId: string;
  hostKind: HostKind;
  flag: RunFlag | null;
  onChange: (flag: RunFlag | null) => void;
}

function isFlagResponse(body: unknown): body is RunFlagResponse {
  return typeof body === 'object' && body !== null && 'flag' in body;
}

export function flagText(flag: RunFlag): string {
  return `Flagged as entered by mistake on ${formatTime(flag.at)}${flag.reason ? `: ${flag.reason}` : ''}`;
}

/**
 * Flag a run as entered by mistake, with an optional reason, or undo the flag. The run and its files stay;
 * a flagged run only drops out of the default run list, the scoring queue and the stats.
 */
export function RunFlagControl({ runId, hostKind, flag, onChange }: Props) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The server refuses the flag for T3 runs for now, so the button would only lead to an error.
  if (hostKind !== 'manual') return null;

  const send = async (body: RunFlagRequest) => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await postJson(runFlagApiPath(runId), body);
      if (res.ok && isFlagResponse(res.body)) {
        onChange(res.body.flag);
        setAsking(false);
        setReason('');
      } else {
        setProblem(errorText(res, 'The flag could not be changed. Reload the page and try again.'));
      }
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="run-flag">
      {flag && (
        <>
          <span className="run-flag__note">{flagText(flag)}</span>
          <button type="button" disabled={busy} onClick={() => void send({ flagged: false })}>
            Undo
          </button>
        </>
      )}
      {!flag && !asking && (
        <button type="button" disabled={busy} onClick={() => setAsking(true)}>
          Flag as entered by mistake
        </button>
      )}
      {!flag && asking && (
        <form
          className="run-flag__form"
          onSubmit={(e) => {
            e.preventDefault();
            void send({ flagged: true, reason });
          }}
        >
          <input
            type="text"
            value={reason}
            maxLength={RUN_FLAG_REASON_MAX}
            placeholder="Reason (optional), e.g. wrong prompt version"
            aria-label="Why this run was entered by mistake (optional)"
            onChange={(e) => setReason(e.target.value)}
            autoFocus
          />
          <button type="submit" disabled={busy}>
            Flag
          </button>
          <button type="button" disabled={busy} onClick={() => setAsking(false)}>
            Cancel
          </button>
        </form>
      )}
      {problem && <span className="output-panel__problem">{problem}</span>}
    </div>
  );
}
