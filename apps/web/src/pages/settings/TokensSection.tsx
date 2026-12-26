import { useEffect, useState, type FormEvent } from 'react';
import {
  AUTH_SIGN_OUT_PATH,
  AUTH_TOKENS_PATH,
  TOKEN_KINDS,
  hostTokensRevokePath,
  tokenRevokePath,
  type AuthSession,
  type TokenCreated,
  type TokenKind,
  type TokenView,
} from '@artscii/shared/auth';
import { errorText, getJson, postJson, SERVER_DOWN, type ApiResult } from '../../api.ts';
import { formatTime } from '../../format.ts';
import { fetchSession } from '../sign-in/session.ts';
import './TokensSection.css';

const KIND_TEXT: Record<TokenKind, string> = {
  ui: 'UI sign-in',
  runner: 'Runner',
  capture: 'Capture worker',
};

export interface TokenDraft {
  kind: TokenKind;
  label: string;
  hostId: string;
}

export interface TokensViewProps {
  session: AuthSession;
  tokens: readonly TokenView[];
  draft: TokenDraft;
  /** The secret of the token just made; shown once, gone on reload. */
  created: TokenCreated | null;
  problem: string | null;
  busy: boolean;
  onDraft(draft: TokenDraft): void;
  onCreate(): void;
  onRevoke(tokenId: string): void;
  onRevokeHost(hostId: string): void;
  onSignOut(): void;
}

/** Hosts with at least one live runner token, for the per-host revoke buttons. */
export function liveRunnerHosts(tokens: readonly TokenView[]): string[] {
  const hosts = tokens
    .filter((t) => t.kind === 'runner' && t.revokedAt === null && t.hostId !== null)
    .map((t) => t.hostId!);
  return [...new Set(hosts)].sort();
}

/** The section without its data loading, so a test can render each state. */
export function TokensView(props: TokensViewProps) {
  const { session, tokens, draft, created, problem, busy } = props;
  const hosts = liveRunnerHosts(tokens);

  function submit(event: FormEvent) {
    event.preventDefault();
    props.onCreate();
  }

  return (
    <section aria-labelledby="settings-sign-in" className="tokens">
      <h3 id="settings-sign-in">Sign-in and tokens</h3>
      <p className="settings__hint">
        {session.required
          ? 'Sign-in is on: this server listens outside loopback, and this browser is signed in.'
          : 'Sign-in is off: this server listens on loopback only. UI tokens take effect once it listens elsewhere; runner tokens always do.'}{' '}
        The server keeps only a hash of each token, so a lost token cannot be shown again: revoke it
        and make a new one.
      </p>
      {session.required && session.signedIn ? (
        <div className="settings__actions">
          <button type="button" onClick={props.onSignOut} disabled={busy}>
            Sign out of this browser
          </button>
        </div>
      ) : null}

      {tokens.length === 0 ? (
        <p className="settings__hint">No tokens yet.</p>
      ) : (
        <div className="tokens__scroll">
          <table className="tokens__table">
            <thead>
              <tr>
                <th scope="col">Label</th>
                <th scope="col">Kind</th>
                <th scope="col">Host</th>
                <th scope="col">Made</th>
                <th scope="col">Last used</th>
                <th scope="col">State</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} data-revoked={t.revokedAt ? true : undefined}>
                  <td>{t.label}</td>
                  <td className="tokens__nowrap">{KIND_TEXT[t.kind]}</td>
                  <td className="tokens__nowrap">{t.hostId ?? '–'}</td>
                  <td className="tokens__time">{formatTime(t.createdAt)}</td>
                  <td className="tokens__time">
                    {t.lastUsedAt ? formatTime(t.lastUsedAt) : 'never'}
                  </td>
                  <td className="tokens__state">
                    {/* The action sits in the State cell, so the table fits the settings column. */}
                    {t.revokedAt ? (
                      <>
                        revoked <span className="tokens__time">{formatTime(t.revokedAt)}</span>
                      </>
                    ) : (
                      <>
                        live{' '}
                        <button
                          type="button"
                          onClick={() => props.onRevoke(t.id)}
                          disabled={busy}
                          aria-label={`Revoke ${t.label}`}
                        >
                          Revoke
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hosts.length > 0 ? (
        <div className="settings__actions">
          {hosts.map((host) => (
            <button
              key={host}
              type="button"
              onClick={() => props.onRevokeHost(host)}
              disabled={busy}
            >
              Revoke every <span className="tokens__nowrap">{host}</span> runner token
            </button>
          ))}
        </div>
      ) : null}

      <form className="settings__preset" onSubmit={submit} noValidate>
        <div className="settings__setting">
          <label className="settings__label" htmlFor="token-kind">
            Kind
          </label>
          <div className="settings__value">
            <select
              id="token-kind"
              value={draft.kind}
              onChange={(e) => props.onDraft({ ...draft, kind: e.target.value as TokenKind })}
            >
              {TOKEN_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_TEXT[kind]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="settings__setting">
          <label className="settings__label" htmlFor="token-label">
            Label
          </label>
          <div className="settings__value">
            <input
              id="token-label"
              value={draft.label}
              maxLength={80}
              placeholder={
                draft.kind === 'ui' ? 'phone' : draft.kind === 'runner' ? 'desktop' : 'capture'
              }
              onChange={(e) => props.onDraft({ ...draft, label: e.target.value })}
            />
          </div>
        </div>
        {draft.kind === 'runner' ? (
          <div className="settings__setting">
            <label className="settings__label" htmlFor="token-host">
              Host
            </label>
            <div className="settings__value">
              <input
                id="token-host"
                value={draft.hostId}
                placeholder="studio"
                spellCheck={false}
                onChange={(e) => props.onDraft({ ...draft, hostId: e.target.value.trim() })}
              />
            </div>
            <p className="settings__hint">
              The runner may claim jobs, renew leases and report only for this host.
            </p>
          </div>
        ) : null}
        {problem ? (
          <ul className="settings__problems" role="alert">
            <li>{problem}</li>
          </ul>
        ) : null}
        <div className="settings__actions">
          <button type="submit" disabled={busy || draft.label.trim() === ''}>
            Make token
          </button>
        </div>
      </form>

      {created ? (
        <div className="tokens__secret" role="status">
          <p>
            <strong>{created.token.label}</strong>: copy this token now. It is shown once and the
            server cannot show it again.
          </p>
          <output className="tokens__value">{created.secret}</output>
        </div>
      ) : null}
    </section>
  );
}

const EMPTY_DRAFT: TokenDraft = { kind: 'ui', label: '', hostId: '' };

interface Loaded {
  session: AuthSession;
  list: ApiResult;
}

async function loadTokens(signal?: AbortSignal): Promise<Loaded> {
  const [session, list] = await Promise.all([
    fetchSession(signal),
    getJson(AUTH_TOKENS_PATH, signal),
  ]);
  return { session, list };
}

export function TokensSection() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [tokens, setTokens] = useState<TokenView[]>([]);
  const [draft, setDraft] = useState<TokenDraft>(EMPTY_DRAFT);
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function apply({ session: s, list }: Loaded) {
    setSession(s);
    if (list.ok && Array.isArray(list.body)) setTokens(list.body as TokenView[]);
    else setProblem(errorText(list, 'The tokens could not be loaded.'));
  }

  async function reload() {
    apply(await loadTokens());
  }

  useEffect(() => {
    const abort = new AbortController();
    loadTokens(abort.signal).then(
      ({ session: s, list }) => {
        setSession(s);
        if (list.ok && Array.isArray(list.body)) setTokens(list.body as TokenView[]);
        else setProblem(errorText(list, 'The tokens could not be loaded.'));
      },
      () => {
        if (!abort.signal.aborted) setProblem(SERVER_DOWN);
      },
    );
    return () => abort.abort();
  }, []);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await run();
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setBusy(false);
    }
  }

  if (!session) return problem ? <p className="settings__problems">{problem}</p> : null;

  return (
    <TokensView
      session={session}
      tokens={tokens}
      draft={draft}
      created={created}
      problem={problem}
      busy={busy}
      onDraft={(next) => {
        setDraft(next);
        setProblem(null);
      }}
      onCreate={() =>
        void act(async () => {
          const body =
            draft.kind === 'runner'
              ? { kind: draft.kind, label: draft.label.trim(), hostId: draft.hostId }
              : { kind: draft.kind, label: draft.label.trim() };
          const res = await postJson(AUTH_TOKENS_PATH, body);
          if (!res.ok) {
            setProblem(errorText(res, 'The token could not be made.'));
            return;
          }
          setCreated(res.body as TokenCreated);
          setDraft({ ...EMPTY_DRAFT, kind: draft.kind });
          await reload();
        })
      }
      onRevoke={(tokenId) =>
        void act(async () => {
          const res = await postJson(tokenRevokePath(tokenId), undefined);
          if (!res.ok) setProblem(errorText(res, 'The token could not be revoked.'));
          if (created?.token.id === tokenId) setCreated(null);
          await reload();
        })
      }
      onRevokeHost={(hostId) =>
        void act(async () => {
          const res = await postJson(hostTokensRevokePath(hostId), undefined);
          if (!res.ok) setProblem(errorText(res, 'The tokens could not be revoked.'));
          await reload();
        })
      }
      onSignOut={() =>
        void act(async () => {
          await postJson(AUTH_SIGN_OUT_PATH, undefined);
          // The app's next request answers 401 and shows the sign-in page; a reload gets there at once.
          window.location.reload();
        })
      }
    />
  );
}
