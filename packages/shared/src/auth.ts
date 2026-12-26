// Sign-in and tokens (ADR 0012). Outside loopback the UI signs in with a UI token and then holds a session
// cookie; runners and the capture worker send their own bearer tokens. The server stores only SHA-256 hashes.
import { z } from 'zod';

export const AUTH_SESSION_PATH = '/api/auth/session';
export const AUTH_SIGN_IN_PATH = '/api/auth/sign-in';
export const AUTH_SIGN_OUT_PATH = '/api/auth/sign-out';
export const AUTH_TOKENS_PATH = '/api/auth/tokens';
export const AUTH_HOSTS_PATH = '/api/auth/hosts';

export function tokenRevokePath(tokenId: string): string {
  return `${AUTH_TOKENS_PATH}/${encodeURIComponent(tokenId)}/revoke`;
}

/** Revokes every runner token of one host at once. */
export function hostTokensRevokePath(hostId: string): string {
  return `${AUTH_HOSTS_PATH}/${encodeURIComponent(hostId)}/revoke`;
}

// The runner's side of the API. The host always comes from the token, never from the request.
export const RUNNER_HELLO_PATH = '/api/runner/hello';
export const RUNNER_CLAIM_PATH = '/api/runner/claim';
export const RUNNER_JOBS_PATH = '/api/runner/jobs';

export const RUNNER_CAPABILITIES_PATH = '/api/runner/capabilities';
export const RUNNER_LIMITS_PATH = '/api/runner/limits';
/** GET: this host's run threads left "archive pending"; POST `/:runId` stores a retry's outcome. */
export const RUNNER_ARCHIVE_PENDING_PATH = '/api/runner/archive-pending';
/**
 * POST `/:runId`: the late watch hands over the answer of a run's first turn that finished after the runner
 * had abandoned it. The server must know this route before a runner that calls it is started.
 */
export const RUNNER_LATE_PATH = '/api/runner/late';

/**
 * What a runner does to one of its jobs (ADR 0013). `state` is a GET, every other action a POST. A judge
 * job's inputs are GETs too, at `jobs/:jobId/inputs/:name` with a signed query (`judgeInputPath`, ADR 0019).
 */
export const RUNNER_JOB_ACTIONS = [
  'heartbeat',
  'thread',
  'complete',
  'fail',
  'release',
  'state',
  'output',
  'failure',
  'metrics',
  'archive',
  'judge-answer',
] as const;
export type RunnerJobAction = (typeof RUNNER_JOB_ACTIONS)[number];

export function runnerJobPath(jobId: string, action: RunnerJobAction): string {
  return `${RUNNER_JOBS_PATH}/${encodeURIComponent(jobId)}/${action}`;
}

export function runnerArchivePendingPath(runId: string): string {
  return `${RUNNER_ARCHIVE_PENDING_PATH}/${encodeURIComponent(runId)}`;
}

export function runnerLatePath(runId: string): string {
  return `${RUNNER_LATE_PATH}/${encodeURIComponent(runId)}`;
}

/** On the render listener: an empty answer the UI loads to see whether the browser reaches that origin at all. */
export const RENDER_PROBE_PATH = '/probe';

/** The issue's sentence, word for word: the usual cause on the LAN is a phone without Caddy's CA. */
export const RENDER_UNREACHABLE_MESSAGE =
  'Render origin unreachable: install the LAN CA or use the tailnet address';

/**
 * `ui` signs the browser in; `runner` acts for one T3 host; `capture` is the capture worker. A token never
 * opens a route of another kind.
 */
export const TOKEN_KINDS = ['ui', 'runner', 'capture'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/** The runner's host ids (runner/src/t3cli/config.ts uses the same rule). */
export const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** What the UI asks on load. `renderOrigin` is null until the browser is signed in. */
export interface AuthSession {
  /** True when the server listens outside loopback (or ARTSCII_AUTH=on). */
  required: boolean;
  signedIn: boolean;
  renderOrigin: string | null;
}

export const signInRequestSchema = z.strictObject({
  token: z.string().min(1).max(200),
});
export type SignInRequest = z.infer<typeof signInRequestSchema>;

const label = z.string().trim().min(1).max(80);

export const createTokenRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ui'), label }),
  z.strictObject({ kind: z.literal('capture'), label }),
  z.strictObject({
    kind: z.literal('runner'),
    label,
    hostId: z.string().regex(HOST_ID_PATTERN, 'lowercase letters, digits and dashes'),
  }),
]);
export type CreateTokenRequest = z.infer<typeof createTokenRequestSchema>;

/** A token as the API lists it: never the secret, never its hash. */
export interface TokenView {
  id: string;
  kind: TokenKind;
  hostId: string | null;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** The one response that carries the secret: the answer to its creation. */
export interface TokenCreated {
  token: TokenView;
  secret: string;
}

export interface RevokeResult {
  revoked: number;
}
