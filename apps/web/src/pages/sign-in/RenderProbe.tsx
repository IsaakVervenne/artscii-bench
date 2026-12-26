import { useEffect, useState } from 'react';
import { RENDER_UNREACHABLE_MESSAGE } from '@artscii/shared/auth';
import { probeRenderOrigin } from './session.ts';

export function RenderUnreachable({ origin }: { origin: string }) {
  return (
    <p className="render-probe" role="alert">
      {RENDER_UNREACHABLE_MESSAGE}. Outputs load from{' '}
      <code className="render-probe__origin">{origin}</code>, which this browser could not reach.
    </p>
  );
}

/**
 * Loads the render listener's probe once per origin and shows one sentence when it fails. Says nothing
 * while it checks or when it works, so the pages look as before.
 */
export function RenderProbe({ origin }: { origin: string }) {
  // The origin whose probe failed, so a new origin starts unflagged without a reset inside the effect.
  const [failedFor, setFailedFor] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void probeRenderOrigin(origin, abort.signal).then((ok) => {
      if (!abort.signal.aborted) setFailedFor(ok ? null : origin);
    });
    return () => abort.abort();
  }, [origin]);
  return failedFor === origin ? <RenderUnreachable origin={origin} /> : null;
}
