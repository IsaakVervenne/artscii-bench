// The standalone runner's `RunnerServer` (./server.ts) over the server's runner API (ADR 0012, ADR 0013). Only the
// runner connects: every call is an outbound HTTPS request with the runner token in the Authorization header,
// never in a URL, and nothing on the T3 host listens.
//
// What leaves the host is built field by field here, from the whitelisted shapes in `@artscii/shared/runner`,
// so an extra field picked up from a T3 cache cannot ride along. The server parses each body strictly as well.
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import {
  RUNNER_ARCHIVE_PENDING_PATH,
  RUNNER_CAPABILITIES_PATH,
  RUNNER_CLAIM_PATH,
  RUNNER_HELLO_PATH,
  RUNNER_LIMITS_PATH,
  runnerArchivePendingPath,
  runnerJobPath,
  runnerLatePath,
  type RunnerJobAction,
} from '@artscii/shared/auth';
import type {
  AccountLimit,
  CollectedOutput,
  HostHealth,
  RunHandle,
  TargetCapability,
} from '@artscii/shared/launcher';
import { judgeInputPath, type JudgeVerdict, type SignedJudgeInput } from '@artscii/shared/judges';
import {
  LATE_NOT_THIS_HOSTS_RUN,
  type LateDelivery,
  type PendingArchive,
  type RunnerClaimResponse,
  type RunnerHelloResponse,
} from '@artscii/shared/runner';
import { limitFields } from '../limits.ts';
import type { TurnMetricsReport } from '../t3cli/adapter.ts';
import type { FinishResult, LeaseResult } from './drive.ts';
import type { JobState, RunnerServer } from './server.ts';

/** Waits between tries of a call that failed on the way (network, 5xx, 429). Inside a 2-minute lease. */
export const RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;
/** How long one ordinary call may take; a claim gets its wait on top. */
export const CALL_TIMEOUT_MS = 30_000;

export interface HttpRunnerServerOptions {
  /** `https://artscii.<tailnet>.ts.net`, or `http://127.0.0.1:8787` on the server's own machine. */
  serverUrl: string;
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
}

/** A refusal from the server: the status and its message, never the request's headers. */
export class RunnerHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'RunnerHttpError';
    this.status = status;
  }
}

const transient = (status: number) => status >= 500 || status === 429 || status === 408;

const copyHandle = (h: RunHandle): RunHandle => ({
  hostId: h.hostId,
  runId: h.runId,
  threadId: h.threadId,
  threadLink: h.threadLink,
  turn: { ordinal: h.turn.ordinal, t3RunId: h.turn.t3RunId, requestedAt: h.turn.requestedAt },
});

const copyCollected = (c: CollectedOutput): CollectedOutput =>
  c.ok
    ? {
        ok: true,
        html: c.html,
        extraction: c.extraction,
        warnings: [...c.warnings],
        reportedModel: c.reportedModel,
      }
    : { ok: false, error: c.error, detail: c.detail };

const copyCapability = (c: TargetCapability): TargetCapability => ({
  hostId: c.hostId,
  providerInstanceId: c.providerInstanceId,
  harness: c.harness,
  authKind: c.authKind,
  accountKey: c.accountKey,
  label: c.label,
  models: c.models.map((m) => ({ slug: m.slug, family: m.family, isDefault: m.isDefault })),
  refusedModels: c.refusedModels.map((r) => ({ slug: r.slug, reason: r.reason })),
  options: c.options.map((o) => ({ id: o.id, values: [...o.values], default: o.default })),
});

/** The metrics report without the runner's own logging flag. */
function copyMetrics(r: TurnMetricsReport) {
  const s = r.stateDb;
  return {
    wallMs: r.wallMs,
    settledAt: r.settledAt,
    limitBefore: r.limitBefore,
    limitAfter: r.limitAfter,
    stateDb: s
      ? {
          status: s.status,
          requestedAt: s.requestedAt,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          tokens: s.tokens,
          toolCounts: s.toolCounts,
          webUsed: s.webUsed,
          subagentsUsed: s.subagentsUsed,
          reportedModel: s.reportedModel,
          reportedOptions: s.reportedOptions,
        }
      : null,
    stateDbProblem: r.stateDbProblem,
    // Copied field by field like everything else this client sends: names and hashes only.
    hostConfig: r.hostConfig
      ? {
          scheme: r.hostConfig.scheme,
          sha256: r.hostConfig.sha256,
          entries: r.hostConfig.entries.map((e) => ({
            kind: e.kind,
            name: e.name,
            sha256: e.sha256,
            files: e.files,
          })),
          truncated: r.hostConfig.truncated,
        }
      : null,
  };
}

export type HttpRunnerServer = RunnerServer & {
  /** The host the token stands for; changes nothing on the server. */
  whoami(): Promise<{ hostId: string }>;
};

export function createHttpRunnerServer(options: HttpRunnerServerOptions): HttpRunnerServer {
  const base = new URL(options.serverUrl);
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const authorization = `Bearer ${options.token}`;

  /**
   * One call, tried again on a network error or a 5xx/429 answer. Every call here is safe to repeat: the lease
   * calls check the holder, an upload of a stored turn answers `already`, a report overwrites the last one.
   */
  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<{ status: number; json: T }> {
    const url = new URL(path, base);
    for (let attempt = 0; ; attempt++) {
      let status: number;
      let json: unknown;
      try {
        const res = await doFetch(url, {
          method,
          headers: {
            authorization,
            accept: 'application/json',
            ...(method === 'POST'
              ? { ...STATE_CHANGE_HEADERS, 'content-type': 'application/json' }
              : {}),
          },
          ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
          // The runner API never redirects; following one could carry the token to another address.
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        const text = await res.text();
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
      } catch (err) {
        // Only the reason: a fetch error never carries the headers, and the URL holds no secret.
        const reason = err instanceof Error ? err.message : String(err);
        if (attempt < delays.length) {
          await sleep(delays[attempt]!);
          continue;
        }
        throw new Error(
          `The server at ${base.origin} did not answer ${method} ${url.pathname}: ${reason}.`,
          {
            cause: err,
          },
        );
      }
      if (transient(status) && attempt < delays.length) {
        await sleep(delays[attempt]!);
        continue;
      }
      if (status === 401) {
        throw new RunnerHttpError(
          401,
          'The server refused the runner token. Make a new runner token for this host in Settings → Sign-in ' +
            'and tokens and put it in the runner token file.',
        );
      }
      return { status, json: json as T };
    }
  }

  const errorOf = (json: unknown, fallback: string) =>
    json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
      ? (json as { error: string }).error
      : fallback;

  /** A 2xx answer's body, else an error with the server's message. */
  async function ok<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await call<T>(method, path, body, timeoutMs);
    if (res.status >= 200 && res.status < 300) return res.json;
    throw new RunnerHttpError(
      res.status,
      errorOf(res.json, `${method} ${path} answered ${res.status}`),
    );
  }

  /**
   * One judge input as bytes (ADR 0019). The URL comes from the server's claim answer; it must be a path of this
   * job's inputs on this server, so the token in the header never goes to another address.
   */
  async function download(jobId: string, input: SignedJudgeInput): Promise<Uint8Array> {
    const url = new URL(input.url, base);
    if (
      !input.url.startsWith('/') ||
      input.url.startsWith('//') ||
      url.origin !== base.origin ||
      url.pathname !== judgeInputPath(jobId, input.name)
    ) {
      throw new RunnerHttpError(
        400,
        `The URL of judge input ${input.name} is not one of job ${jobId}'s.`,
      );
    }
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'GET',
          headers: { authorization },
          redirect: 'error',
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (attempt < delays.length) {
          await sleep(delays[attempt]!);
          continue;
        }
        throw new Error(
          `The server at ${base.origin} did not hand out judge input ${input.name}: ${reason}.`,
          {
            cause: err,
          },
        );
      }
      if (transient(res.status) && attempt < delays.length) {
        await sleep(delays[attempt]!);
        continue;
      }
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      throw new RunnerHttpError(
        res.status,
        errorOf(json, `judge input ${input.name} answered ${res.status}`),
      );
    }
  }

  /** A lease call: 409 and 404 mean this runner does not hold the job (any more), which driveJob handles. */
  async function lease(
    jobId: string,
    action: RunnerJobAction,
    body: unknown,
  ): Promise<LeaseResult & FinishResult> {
    const res = await call<{ leaseExpiresAt?: string; error?: string }>(
      'POST',
      runnerJobPath(jobId, action),
      body,
    );
    if (res.status >= 200 && res.status < 300) {
      return res.json?.leaseExpiresAt
        ? { ok: true, leaseExpiresAt: res.json.leaseExpiresAt }
        : ({ ok: true } as LeaseResult & FinishResult);
    }
    if (res.status === 409 || res.status === 404) {
      return { ok: false, reason: errorOf(res.json, `the server answered ${res.status}`) };
    }
    throw new RunnerHttpError(res.status, errorOf(res.json, `${action} answered ${res.status}`));
  }

  return {
    whoami: () => ok<{ hostId: string }>('GET', RUNNER_HELLO_PATH),
    async reportHealth(health: HostHealth) {
      return ok<RunnerHelloResponse>('POST', RUNNER_HELLO_PATH, {
        t3Version: health.t3Version,
        healthy: health.ok,
        problem: health.problem,
      });
    },
    async reportCapabilities(capabilities) {
      return ok<{ accounts: number; targets: number }>('POST', RUNNER_CAPABILITIES_PATH, {
        capabilities: capabilities.map(copyCapability),
      });
    },
    async reportLimits(limits: AccountLimit[]) {
      await ok('POST', RUNNER_LIMITS_PATH, { limits: limits.map(limitFields) });
    },
    async claim(workerId, waitMs) {
      const res = await ok<RunnerClaimResponse>(
        'POST',
        RUNNER_CLAIM_PATH,
        { workerId, waitMs },
        waitMs + CALL_TIMEOUT_MS,
      );
      return res.work;
    },

    heartbeat: (jobId, workerId) => lease(jobId, 'heartbeat', { workerId }),
    reportThread: (jobId, workerId, thread) =>
      lease(jobId, 'thread', {
        workerId,
        threadId: thread.threadId,
        threadLink: thread.threadLink,
      }),
    complete: (jobId, workerId) => lease(jobId, 'complete', { workerId }),
    fail: (jobId, workerId, error) => lease(jobId, 'fail', { workerId, error }),
    release: (jobId, workerId, reason) => lease(jobId, 'release', { workerId, reason }),

    async jobState(jobId) {
      const res = await call<JobState>('GET', runnerJobPath(jobId, 'state'));
      if (res.status === 404) return null;
      if (res.status >= 200 && res.status < 300) return res.json;
      throw new RunnerHttpError(res.status, errorOf(res.json, `state answered ${res.status}`));
    },

    async deliverRun(jobId, workerId, handle, collected) {
      const res = await ok<{ stored: 'delivered' | 'already' }>(
        'POST',
        runnerJobPath(jobId, 'output'),
        {
          workerId,
          handle: copyHandle(handle),
          collected: copyCollected(collected),
        },
      );
      return res.stored;
    },
    async recordRunFailure(jobId, handle, status, error) {
      await ok('POST', runnerJobPath(jobId, 'failure'), {
        handle: handle ? copyHandle(handle) : null,
        status,
        error,
      });
    },
    async deliverFollowUp(jobId, workerId, handle, collected) {
      await ok('POST', runnerJobPath(jobId, 'output'), {
        workerId,
        handle: copyHandle(handle),
        collected: copyCollected(collected),
      });
    },
    async recordFollowUpFailure(jobId, handle, status, error) {
      return ok<{ stored: boolean }>('POST', runnerJobPath(jobId, 'failure'), {
        handle: copyHandle(handle),
        status,
        error,
      });
    },
    fetchJudgeInput: (jobId, input) => download(jobId, input),
    async deliverJudge(jobId, workerId, handle, reply, reportedModel) {
      return ok<JudgeVerdict>('POST', runnerJobPath(jobId, 'judge-answer'), {
        workerId,
        handle: copyHandle(handle),
        reply,
        reportedModel,
      });
    },
    async recordJudgeFailure(jobId, handle, status, error) {
      await ok('POST', runnerJobPath(jobId, 'failure'), {
        handle: handle ? copyHandle(handle) : null,
        status,
        error,
      });
    },
    async recordMetrics(jobId, report) {
      return ok<{ stored: boolean; subagentsWhileOff: boolean }>(
        'POST',
        runnerJobPath(jobId, 'metrics'),
        copyMetrics(report),
      );
    },
    async setArchive(jobId, state, detail) {
      await ok('POST', runnerJobPath(jobId, 'archive'), { state, detail });
    },
    async archivePending() {
      const res = await ok<{ pending: PendingArchive[] }>('GET', RUNNER_ARCHIVE_PENDING_PATH);
      return res.pending;
    },
    async settleArchive(runId, state, detail) {
      await ok('POST', runnerArchivePendingPath(runId), { state, detail });
    },
    async deliverLate(handle, collected, metrics): Promise<LateDelivery> {
      const res = await call<{ stored?: 'delivered' | 'already'; error?: string }>(
        'POST',
        runnerLatePath(handle.runId),
        {
          handle: copyHandle(handle),
          collected: copyCollected(collected),
          metrics: metrics ? copyMetrics(metrics) : null,
        },
      );
      if (res.status >= 200 && res.status < 300 && res.json?.stored) {
        return { stored: res.json.stored };
      }
      const error = errorOf(res.json, `the late delivery answered ${res.status}`);
      // A refusal for good. Any other 404 is an older server that lacks the route: thrown, so the watch
      // tries again once the server is updated instead of giving the run up.
      if (res.status === 409 || (res.status === 404 && error === LATE_NOT_THIS_HOSTS_RUN)) {
        return { refused: error };
      }
      throw new RunnerHttpError(res.status, error);
    },
  };
}
