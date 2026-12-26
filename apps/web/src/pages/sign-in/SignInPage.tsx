import { useState, type FormEvent } from 'react';
import { AUTH_SIGN_IN_PATH, type AuthSession } from '@artscii/shared/auth';
import { errorText, postJson, SERVER_DOWN } from '../../api.ts';
import { fetchSession, isAuthSession } from './session.ts';
import './SignInPage.css';

export const CREATE_UI_TOKEN = 'npm run auth -- create ui --label phone';
/**
 * Holds both when the server listens outside loopback and when `ARTSCII_AUTH=on` puts sign-in on behind a proxy
 * on the same machine (ADR 0012), so it does not say why the server asks.
 */
export const SIGN_IN_INTRO =
  'This ArtSCII server asks for a sign-in. Enter a UI token once in each browser; the browser then keeps ' +
  'its session for 30 days.';
export const COOKIE_DROPPED =
  'Signed in, but this browser did not keep the session cookie. Open ArtSCII over https (its tailnet or LAN ' +
  'address), not plain http.';

export interface SignInFormProps {
  token: string;
  busy: boolean;
  error: string | null;
  onChange(token: string): void;
  onSubmit(): void;
}

/** The form alone, so a test can render each state without a server. Same markup as a settings field. */
export function SignInForm({ token, busy, error, onChange, onSubmit }: SignInFormProps) {
  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit();
  }
  return (
    <form className="settings__preset sign-in__card" onSubmit={submit} noValidate>
      <div className="settings__setting" data-invalid={error ? true : undefined}>
        <label className="settings__label" htmlFor="sign-in-token">
          UI token
        </label>
        <div className="settings__value">
          {/* A password field, so the phone's password manager can keep the token. */}
          <input
            id="sign-in-token"
            className="sign-in__token"
            type="password"
            name="password"
            autoComplete="current-password"
            spellCheck={false}
            value={token}
            aria-describedby="sign-in-hint"
            aria-invalid={error ? true : undefined}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
        <p className="settings__hint" id="sign-in-hint">
          Make one on the server with <code className="sign-in__command">{CREATE_UI_TOKEN}</code>,
          or under Settings → Sign-in on a browser that is signed in already.
        </p>
        {error ? (
          <ul className="settings__problems" role="alert">
            <li>{error}</li>
          </ul>
        ) : null}
      </div>
      <div className="settings__actions">
        <button type="submit" disabled={busy || token.trim() === ''}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </div>
    </form>
  );
}

/** Shown instead of every page while the server asks for a sign-in (ADR 0012). */
export function SignInPage({ onSignedIn }: { onSignedIn(session: AuthSession): void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      const res = await postJson(AUTH_SIGN_IN_PATH, { token: token.trim() });
      if (!res.ok || !isAuthSession(res.body)) {
        setError(errorText(res, 'The sign-in failed.'));
        return;
      }
      // The answer says signed in; ask again to see whether the browser kept the cookie (it drops a Secure
      // cookie on plain http).
      const session = await fetchSession();
      if (session.signedIn) {
        setToken('');
        onSignedIn(session);
      } else {
        setError(COOKIE_DROPPED);
      }
    } catch {
      setError(SERVER_DOWN);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings sign-in">
      <h2>Sign in</h2>
      <p className="settings__intro">{SIGN_IN_INTRO}</p>
      <SignInForm
        token={token}
        busy={busy}
        error={error}
        onChange={(next) => {
          setToken(next);
          setError(null);
        }}
        onSubmit={() => void signIn()}
      />
    </div>
  );
}
