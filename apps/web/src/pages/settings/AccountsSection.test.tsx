import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AccountView } from '@artscii/shared/accounts';
import type { ApiResult } from '../../api.ts';
import { AccountsView, draftOf, saveAccountEdit } from './AccountsSection.tsx';

const noop = () => undefined;
const account = (over: Partial<AccountView>): AccountView => ({
  id: '01ACCOUNTFOUR',
  label: 'Claude 4',
  labelSource: 'user',
  kind: 'subscription',
  maxParallel: 1,
  usable: true,
  seenAs: ['studio / claudeAgent'],
  createdAt: '2026-12-03T10:00:00.000Z',
  updatedAt: '2026-12-03T10:00:00.000Z',
  ...over,
});

describe('Settings → Accounts', () => {
  it('lists each account with where it was seen and its "not used" mark in words', () => {
    const html = renderToStaticMarkup(
      <AccountsView
        accounts={[
          account({}),
          account({
            id: '01ACCOUNTONE',
            label: 'Claude 1',
            usable: false,
            seenAs: ['rack / claudeAgent_claude_5', 'studio / claudeAgent_claude_5'],
          }),
          account({
            id: '01ACCOUNTNEW',
            label: '? claudeAgent_x on studio',
            labelSource: 'seeded',
          }),
        ]}
        busyId={null}
        problems={{}}
        onUsable={noop}
      />,
    );
    const text = html.replace(/<[^>]+>/g, '|');
    expect(text).toContain('rack / claudeAgent_claude_5');
    expect(text).toContain('studio / claudeAgent_claude_5');
    expect(html).toContain('aria-label="Use Claude 1 for new runs and judges"');
    expect(html.match(/<tr data-not-used="true">/g)).toHaveLength(1);
    expect(text).toContain('not used');
    expect(text).toContain('(not named yet)');
  });

  it("shows a failed save on the account's own row and disables the box being saved", () => {
    const html = renderToStaticMarkup(
      <AccountsView
        accounts={[account({}), account({ id: '01ACCOUNTONE', label: 'Claude 1' })]}
        busyId="01ACCOUNTONE"
        problems={{ '01ACCOUNTONE': 'No account 01ACCOUNTONE; reload the account list.' }}
        onUsable={noop}
      />,
    );
    expect(html).toMatch(
      /aria-label="Use Claude 1 for new runs and judges"[^>]*disabled=""|disabled=""[^>]*aria-label="Use Claude 1/,
    );
    const accountOneRow = html.indexOf('Use Claude 1');
    expect(html.indexOf('reload the account list')).toBeGreaterThan(accountOneRow);
    expect(html).toContain('role="alert"');
  });

  it('says when no runner has reported an account', () => {
    const html = renderToStaticMarkup(
      <AccountsView accounts={[]} busyId={null} problems={{}} onUsable={noop} />,
    );
    expect(html).toContain('No runner has reported an account yet.');
  });
});

describe('Settings → Accounts editing', () => {
  it('gives every account an Edit button and opens the edit row under the account being edited', () => {
    const accountOne = account({ id: '01ACCOUNTONE', label: 'Claude 1', maxParallel: 2 });
    const html = renderToStaticMarkup(
      <AccountsView
        accounts={[account({}), accountOne]}
        busyId={null}
        problems={{}}
        onUsable={noop}
        edit={{ id: accountOne.id, draft: draftOf(accountOne), problems: {}, busy: false }}
      />,
    );
    expect(html).toContain('aria-label="Edit Claude 4"');
    expect(html).toContain('aria-label="Edit Claude 1"');
    // Only one account is edited at a time: Claude 4's button waits, Claude 1's says it is open.
    expect(html).toMatch(/aria-label="Edit Claude 4"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Edit Claude 1"[^>]*aria-expanded="true"/);
    expect(html.indexOf('class="accounts__edit-row"')).toBeGreaterThan(
      html.indexOf('Edit Claude 1'),
    );
    expect(html).toMatch(/<input id="account-label-01ACCOUNTONE"[^>]*value="Claude 1"/);
    expect(html).toMatch(
      /id="account-turns-01ACCOUNTONE"[^>]*value="2"|value="2"[^>]*id="account-turns/,
    );
    expect(html).toContain('min="1"');
    expect(html).toContain('max="10"');
    expect(html).toContain('noValidate=""');
    expect(html).toContain('counted across every');
    expect(html).not.toContain('role="alert"');
  });

  it("puts a refused value's sentence under its own field and marks only that field", () => {
    const accountOne = account({ id: '01ACCOUNTONE', label: 'Claude 1' });
    const html = renderToStaticMarkup(
      <AccountsView
        accounts={[accountOne]}
        busyId={null}
        problems={{}}
        onUsable={noop}
        edit={{
          id: accountOne.id,
          draft: { label: 'claude 4', maxParallel: '1' },
          problems: {
            label: 'Another account is already labelled "claude 4" (labels ignore case).',
          },
          busy: false,
        }}
      />,
    );
    const label = html.indexOf('id="account-label-01ACCOUNTONE"');
    const problem = html.indexOf('already labelled');
    const turns = html.indexOf('id="account-turns-01ACCOUNTONE"');
    expect(problem).toBeGreaterThan(label);
    expect(problem).toBeLessThan(turns);
    expect(html).toMatch(/id="account-label-01ACCOUNTONE"[^>]*aria-invalid="true"/);
    expect(html).toContain('aria-describedby="account-label-01ACCOUNTONE-problem"');
    expect(html).not.toMatch(/id="account-turns-01ACCOUNTONE"[^>]*aria-invalid/);
    // The row itself still shows the stored label.
    expect(html).toMatch(/<td><span class="accounts__name"><span>Claude 1</);
  });
});

describe('saveAccountEdit', () => {
  const ok = (body: unknown): ApiResult => ({ status: 200, ok: true, body });
  const refused = (status: number, error: string): ApiResult => ({
    status,
    ok: false,
    body: { error },
  });

  it('sends only the fields that changed, each to its own route', async () => {
    const accountFour = account({});
    const calls: [string, unknown][] = [];
    const result = await saveAccountEdit(
      accountFour,
      { label: 'Claude 4', maxParallel: ' 3 ' },
      (path, body) => {
        calls.push([path, body]);
        return Promise.resolve(ok({ ...accountFour, maxParallel: 3 }));
      },
    );
    expect(calls).toEqual([['/api/accounts/01ACCOUNTFOUR/max-parallel', { maxParallel: 3 }]]);
    expect(result.saved.maxParallel).toBe(3);
    expect(result.problems).toEqual({});
  });

  it('keeps a saved label when the turns are refused, with the server sentence on the turns', async () => {
    const accountFour = account({ labelSource: 'seeded', label: '? claudeAgent on studio' });
    const calls: string[] = [];
    const result = await saveAccountEdit(
      accountFour,
      { label: 'Claude Pro', maxParallel: '11' },
      (path) => {
        calls.push(path);
        return Promise.resolve(
          path.endsWith('/label')
            ? ok({ ...accountFour, label: 'Claude Pro', labelSource: 'user' })
            : refused(400, 'Turns at once is a whole number from 1 to 10.'),
        );
      },
    );
    expect(calls).toEqual([
      '/api/accounts/01ACCOUNTFOUR/label',
      '/api/accounts/01ACCOUNTFOUR/max-parallel',
    ]);
    expect(result.saved.label).toBe('Claude Pro');
    expect(result.saved.labelSource).toBe('user');
    expect(result.saved.maxParallel).toBe(1);
    expect(result.problems).toEqual({
      maxParallel: 'Turns at once is a whole number from 1 to 10.',
    });
  });

  it('sends the turns even when the label is refused, an empty field as 0 for the server to refuse', async () => {
    const accountFour = account({});
    const bodies: unknown[] = [];
    const result = await saveAccountEdit(
      accountFour,
      { label: 'claude 1', maxParallel: '' },
      (path, body) => {
        bodies.push(body);
        return Promise.resolve(
          path.endsWith('/label')
            ? refused(409, 'Another account is already labelled "claude 1" (labels ignore case).')
            : refused(400, 'Turns at once is a whole number from 1 to 10.'),
        );
      },
    );
    expect(bodies).toEqual([{ label: 'claude 1' }, { maxParallel: 0 }]);
    expect(result.saved).toBe(accountFour);
    expect(Object.keys(result.problems)).toEqual(['label', 'maxParallel']);
  });

  it('says the server is not reachable when a request fails', async () => {
    const accountFour = account({});
    const result = await saveAccountEdit(accountFour, { label: 'CP2', maxParallel: '1' }, () =>
      Promise.reject(new TypeError('Failed to fetch')),
    );
    expect(result.problems.label).toMatch(/server/i);
  });
});
