import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RENDER_UNREACHABLE_MESSAGE, type TokenView } from '@artscii/shared/auth';
import { TokensView, liveRunnerHosts, type TokensViewProps } from '../settings/TokensSection.tsx';
import { RenderUnreachable } from './RenderProbe.tsx';
import { isAuthSession } from './session.ts';
import { CREATE_UI_TOKEN, SIGN_IN_INTRO, SignInForm, SignInPage } from './SignInPage.tsx';

const noop = () => undefined;

describe('sign-in form', () => {
  // Sign-in is on outside loopback and also with ARTSCII_AUTH=on behind a local proxy.
  it('says the server asks for a sign-in without claiming why', () => {
    const html = renderToStaticMarkup(<SignInPage onSignedIn={noop} />);
    expect(html).toContain(SIGN_IN_INTRO);
    expect(SIGN_IN_INTRO).toMatch(/asks for a sign-in/);
    expect(html).not.toMatch(/reachable from other machines/);
  });

  it('asks for the token in a password field the phone can save, and says where to get one', () => {
    const html = renderToStaticMarkup(
      <SignInForm token="" busy={false} error={null} onChange={noop} onSubmit={noop} />,
    );
    expect(html).toContain('type="password"');
    expect(html).toMatch(/autocomplete="current-password"/i);
    expect(html).toContain(CREATE_UI_TOKEN);
    // Nothing typed yet: the button is off.
    expect(html).toMatch(/<button type="submit" disabled="">Sign in<\/button>/);
  });

  it('shows the server sentence next to the field', () => {
    const html = renderToStaticMarkup(
      <SignInForm
        token="x"
        busy={false}
        error="That token is not valid."
        onChange={noop}
        onSubmit={noop}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('That token is not valid.');
    expect(html).toContain('aria-invalid="true"');
  });
});

describe('render probe', () => {
  it('names the origin', () => {
    const html = renderToStaticMarkup(<RenderUnreachable origin="https://192.168.1.20:8443" />);
    expect(html).toContain(RENDER_UNREACHABLE_MESSAGE);
    expect(RENDER_UNREACHABLE_MESSAGE).toBe(
      'Render origin unreachable: install the LAN CA or use the tailnet address',
    );
    expect(html).toContain('https://192.168.1.20:8443');
  });

  it('reads only a well-formed session answer', () => {
    expect(isAuthSession({ required: true, signedIn: false, renderOrigin: null })).toBe(true);
    expect(isAuthSession({ required: true, signedIn: 'yes', renderOrigin: null })).toBe(false);
    expect(isAuthSession(null)).toBe(false);
  });
});

const token = (over: Partial<TokenView>): TokenView => ({
  id: '01KAAAAAAAAAAAAAAAAAAAAAAA',
  kind: 'runner',
  hostId: 'rack',
  label: 'capture-host',
  createdAt: '2026-11-28T10:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  ...over,
});

function view(over: Partial<TokensViewProps> = {}): string {
  return renderToStaticMarkup(
    <TokensView
      session={{ required: true, signedIn: true, renderOrigin: 'https://r' }}
      tokens={[]}
      draft={{ kind: 'runner', label: 'mini', hostId: 'studio' }}
      created={null}
      problem={null}
      busy={false}
      onDraft={noop}
      onCreate={noop}
      onRevoke={noop}
      onRevokeHost={noop}
      onSignOut={noop}
      {...over}
    />,
  );
}

describe('token section', () => {
  it('offers sign-out only while sign-in is on', () => {
    expect(view()).toContain('Sign out of this browser');
    expect(
      view({ session: { required: false, signedIn: false, renderOrigin: null } }),
    ).not.toContain('Sign out');
  });

  it('lists tokens with a revoke per live token and per host, and keeps host ids whole', () => {
    const html = view({
      tokens: [
        token({}),
        token({
          id: '01KBBBBBBBBBBBBBBBBBBBBBBB',
          label: 'old',
          revokedAt: '2026-11-28T11:00:00.000Z',
        }),
        token({ id: '01KCCCCCCCCCCCCCCCCCCCCCCC', kind: 'ui', hostId: null, label: 'phone' }),
      ],
    });
    expect(html.match(/>Revoke</g)).toHaveLength(2);
    expect(html).toContain('Revoke every <span class="tokens__nowrap">rack</span> runner token');
    expect(html).toContain('<td class="tokens__nowrap">rack</td>');
    expect(html).toContain('data-revoked="true"');
  });

  it('shows a new secret once, in the section, and asks for a host only for runner tokens', () => {
    const secret = `artscii_01KAAAAAAAAAAAAAAAAAAAAAAA_${'a'.repeat(43)}`;
    const html = view({ created: { token: token({}), secret } });
    expect(html).toContain(secret);
    expect(html).toContain('shown once');
    expect(html).toContain('id="token-host"');
    expect(view({ draft: { kind: 'ui', label: 'phone', hostId: '' } })).not.toContain(
      'id="token-host"',
    );
  });

  it('collects the hosts that still have a live runner token', () => {
    expect(
      liveRunnerHosts([
        token({ hostId: 'b' }),
        token({ hostId: 'a' }),
        token({ hostId: 'a' }),
        token({ hostId: 'c', revokedAt: 'x' }),
        token({ kind: 'ui', hostId: null }),
      ]),
    ).toEqual(['a', 'b']);
  });
});
