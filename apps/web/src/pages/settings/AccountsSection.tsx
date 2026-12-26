// Settings → Accounts: every account a runner reported, one row per account key, with the "not used" mark.
// The label and turns at once are edited in a row under the account, through the routes the API already had.
import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ACCOUNTS_PATH,
  accountLabelPath,
  accountMaxParallelPath,
  accountUsablePath,
  MAX_PARALLEL_LIMIT,
  type AccountView,
} from '@artscii/shared/accounts';
import { errorText, getJson, putJson, SERVER_DOWN, type ApiResult } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import './AccountsSection.css';

const KIND_TEXT: Record<string, string> = {
  subscription: 'subscription',
  'custom-endpoint': 'custom endpoint',
  none: 'no sign-in',
};

const SAVE_FAILED = 'The account could not be saved. Try again.';

function withoutKey(map: Readonly<Record<string, string>>, key: string): Record<string, string> {
  const next = { ...map };
  delete next[key];
  return next;
}

/** What the edit row holds: the fields as typed, so a refused value stays in its field. */
export interface AccountDraft {
  label: string;
  maxParallel: string;
}

/** The server's sentence for each refused field. */
export interface AccountEditProblems {
  label?: string;
  maxParallel?: string;
}

export function draftOf(a: AccountView): AccountDraft {
  return { label: a.label, maxParallel: String(a.maxParallel) };
}

/**
 * Saves the fields that changed, each through its own route, so a refused one leaves the other saved. The
 * browser does not check the values first: the server's sentence is the one the user sees. An unchanged label is not
 * sent, so saving only the turns of an account nobody named yet does not hit the "?" rule.
 */
export async function saveAccountEdit(
  account: AccountView,
  draft: AccountDraft,
  put: (path: string, payload: unknown) => Promise<ApiResult>,
): Promise<{ saved: AccountView; problems: AccountEditProblems }> {
  let saved = account;
  const problems: AccountEditProblems = {};
  const send = async (path: string, payload: unknown): Promise<string | null> => {
    try {
      const res = await put(path, payload);
      if (!res.ok) return errorText(res, SAVE_FAILED);
      saved = res.body as AccountView;
      return null;
    } catch {
      return SERVER_DOWN;
    }
  };
  if (draft.label !== account.label) {
    const problem = await send(accountLabelPath(account.id), { label: draft.label });
    if (problem) problems.label = problem;
  }
  if (draft.maxParallel.trim() !== String(account.maxParallel)) {
    // "" and "2.5" go as 0 and 2.5, which the server refuses with its range; NaN goes as null.
    const problem = await send(accountMaxParallelPath(account.id), {
      maxParallel: Number(draft.maxParallel.trim()),
    });
    if (problem) problems.maxParallel = problem;
  }
  return { saved, problems };
}

export interface AccountEdit {
  id: string;
  draft: AccountDraft;
  problems: AccountEditProblems;
  busy: boolean;
}

export interface AccountsViewProps {
  accounts: readonly AccountView[];
  /** The account whose mark is being saved. */
  busyId: string | null;
  /** The server's sentence for an account whose save failed, by account id. */
  problems: Readonly<Record<string, string>>;
  onUsable(id: string, usable: boolean): void;
  /** The account being edited, if any. */
  edit?: AccountEdit | null;
  onEdit?(id: string): void;
  onDraft?(draft: AccountDraft): void;
  onSave?(): void;
  onCancel?(): void;
}

const noop = () => undefined;

/** The section without its data loading, so a test can render each state. */
export function AccountsView(props: AccountsViewProps) {
  const { accounts, busyId, problems, onUsable, edit = null } = props;
  return (
    <section aria-labelledby="settings-accounts" className="accounts">
      <h3 id="settings-accounts">Accounts</h3>
      <p className="settings__hint">
        One row per subscription or API key a runner reported; the same account on several hosts is
        one row. An account marked not used offers no targets in the launch dialog and judges
        nothing, on every host. Runs already made on it stay in the results and on the run board.
      </p>
      {accounts.length === 0 ? (
        <p className="settings__hint">No runner has reported an account yet.</p>
      ) : (
        <div className="accounts__scroll">
          <table className="accounts__table">
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col">Kind</th>
                <th scope="col">Seen as</th>
                <th scope="col">Turns at once</th>
                <th scope="col">New runs and judges</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <AccountRow
                  key={a.id}
                  account={a}
                  busy={busyId === a.id}
                  problem={problems[a.id] ?? null}
                  edit={edit?.id === a.id ? edit : null}
                  editing={edit !== null}
                  onUsable={onUsable}
                  onEdit={props.onEdit ?? noop}
                  onDraft={props.onDraft ?? noop}
                  onSave={props.onSave ?? noop}
                  onCancel={props.onCancel ?? noop}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const editButtonId = (id: string) => `account-edit-${id}`;

function AccountRow(props: {
  account: AccountView;
  busy: boolean;
  problem: string | null;
  /** This account's edit, when it is the one being edited. */
  edit: AccountEdit | null;
  /** Some account is being edited, so the other Edit buttons wait. */
  editing: boolean;
  onUsable(id: string, usable: boolean): void;
  onEdit(id: string): void;
  onDraft(draft: AccountDraft): void;
  onSave(): void;
  onCancel(): void;
}) {
  const { account: a, busy, problem, edit, onUsable } = props;
  return (
    <>
      <tr data-not-used={!a.usable || undefined} data-editing={edit ? true : undefined}>
        <td>
          <span className="accounts__name">
            <span>
              {a.label}
              {a.labelSource === 'seeded' ? (
                <span className="settings__meta"> (not named yet)</span>
              ) : null}
            </span>
            <button
              type="button"
              id={editButtonId(a.id)}
              className="accounts__edit-button"
              aria-label={`Edit ${a.label}`}
              aria-expanded={edit ? true : false}
              disabled={props.editing && !edit}
              onClick={() => (edit ? props.onCancel() : props.onEdit(a.id))}
            >
              Edit
            </button>
          </span>
        </td>
        <td className="accounts__nowrap">{KIND_TEXT[a.kind] ?? a.kind}</td>
        <td>
          {a.seenAs.length === 0 ? (
            '–'
          ) : (
            <ul className="accounts__seen">
              {a.seenAs.map((s) => (
                <li key={s}>
                  <Id>{s}</Id>
                </li>
              ))}
            </ul>
          )}
        </td>
        <td className="accounts__count">{a.maxParallel}</td>
        <td className="accounts__usable">
          <label>
            <input
              type="checkbox"
              checked={a.usable}
              disabled={busy}
              aria-label={`Use ${a.label} for new runs and judges`}
              onChange={(e) => onUsable(a.id, e.target.checked)}
            />{' '}
            {a.usable ? 'used' : 'not used'}
          </label>
        </td>
      </tr>
      {edit ? (
        <tr className="accounts__edit-row">
          <td colSpan={5}>
            <AccountEditForm
              account={a}
              edit={edit}
              onDraft={props.onDraft}
              onSave={props.onSave}
              onCancel={props.onCancel}
            />
          </td>
        </tr>
      ) : null}
      {problem ? (
        <tr className="accounts__problem-row">
          <td colSpan={5}>
            <ul className="settings__problems" role="alert">
              <li>{problem}</li>
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function AccountEditForm(props: {
  account: AccountView;
  edit: AccountEdit;
  onDraft(draft: AccountDraft): void;
  onSave(): void;
  onCancel(): void;
}) {
  const { account: a, edit } = props;
  const { draft, problems, busy } = edit;
  const labelId = `account-label-${a.id}`;
  const turnsId = `account-turns-${a.id}`;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy) props.onSave();
  };
  const escape = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      props.onCancel();
    }
  };
  return (
    <form
      className="accounts__edit"
      aria-label={`Edit ${a.label}`}
      onSubmit={submit}
      onKeyDown={escape}
      noValidate
    >
      <div className="accounts__fields">
        <div className="accounts__field" data-invalid={problems.label ? true : undefined}>
          <label htmlFor={labelId}>Label</label>
          <input
            id={labelId}
            value={draft.label}
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            aria-invalid={problems.label ? true : undefined}
            aria-describedby={problems.label ? `${labelId}-problem` : undefined}
            onChange={(e) => props.onDraft({ ...draft, label: e.target.value })}
          />
          {problems.label ? (
            <p className="accounts__field-problem" id={`${labelId}-problem`} role="alert">
              {problems.label}
            </p>
          ) : null}
        </div>
        <div className="accounts__field" data-invalid={problems.maxParallel ? true : undefined}>
          <label htmlFor={turnsId}>Turns at once</label>
          <input
            id={turnsId}
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_PARALLEL_LIMIT}
            step={1}
            value={draft.maxParallel}
            aria-invalid={problems.maxParallel ? true : undefined}
            aria-describedby={
              problems.maxParallel ? `${turnsId}-problem ${turnsId}-hint` : `${turnsId}-hint`
            }
            onChange={(e) => props.onDraft({ ...draft, maxParallel: e.target.value })}
          />
          {problems.maxParallel ? (
            <p className="accounts__field-problem" id={`${turnsId}-problem`} role="alert">
              {problems.maxParallel}
            </p>
          ) : null}
        </div>
        <div className="settings__actions accounts__edit-actions">
          <button type="submit" disabled={busy}>
            Save
          </button>
          <button type="button" onClick={props.onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
      <p className="settings__hint accounts__edit-hint" id={`${turnsId}-hint`}>
        Turns at once: how many turns this account may run at the same time, counted across every
        host, from 1 to {MAX_PARALLEL_LIMIT}. The limit gate still holds a run when the account
        nears its usage limit. Settings and presets that name the old label keep it; a launch then
        says which label to fix.
      </p>
    </form>
  );
}

export function AccountsSection() {
  const [accounts, setAccounts] = useState<AccountView[] | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [edit, setEdit] = useState<AccountEdit | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    getJson(ACCOUNTS_PATH, abort.signal).then(
      (res) => {
        if (res.ok && Array.isArray(res.body)) setAccounts(res.body as AccountView[]);
        else setLoadProblem(errorText(res, 'The accounts could not be loaded. Reload the page.'));
      },
      () => {
        if (!abort.signal.aborted) setLoadProblem(SERVER_DOWN);
      },
    );
    return () => abort.abort();
  }, []);

  const replace = (saved: AccountView) =>
    setAccounts((list) => list?.map((a) => (a.id === saved.id ? saved : a)) ?? list);

  async function setUsable(id: string, usable: boolean) {
    setBusyId(id);
    setProblems((p) => withoutKey(p, id));
    // The box is not moved ahead of the server, so a failed save leaves it as it was.
    const problem = await putJson(accountUsablePath(id), { usable }).then(
      (res) => {
        if (!res.ok) return errorText(res, SAVE_FAILED);
        replace(res.body as AccountView);
        return null;
      },
      () => SERVER_DOWN,
    );
    setBusyId(null);
    if (problem !== null) setProblems((p) => ({ ...p, [id]: problem }));
  }

  /** Closes the edit row and gives the focus back to the account's Edit button. */
  function close(id: string) {
    setEdit(null);
    requestAnimationFrame(() => document.getElementById(editButtonId(id))?.focus());
  }

  async function save() {
    const current = edit;
    const account = accounts?.find((a) => a.id === current?.id);
    if (!current || !account) return;
    setEdit({ ...current, busy: true, problems: {} });
    const { saved, problems: refused } = await saveAccountEdit(account, current.draft, putJson);
    replace(saved);
    if (!refused.label && !refused.maxParallel) {
      close(account.id);
      return;
    }
    // A refused field keeps what was typed; a saved one shows what the server stored.
    setEdit({
      id: account.id,
      busy: false,
      problems: refused,
      draft: {
        label: refused.label ? current.draft.label : saved.label,
        maxParallel: refused.maxParallel ? current.draft.maxParallel : String(saved.maxParallel),
      },
    });
  }

  if (loadProblem) {
    return (
      <section aria-labelledby="settings-accounts" className="accounts">
        <h3 id="settings-accounts">Accounts</h3>
        <p className="settings__problems">{loadProblem}</p>
      </section>
    );
  }
  if (!accounts) return null;
  return (
    <AccountsView
      accounts={accounts}
      busyId={busyId}
      problems={problems}
      onUsable={(id, usable) => void setUsable(id, usable)}
      edit={edit}
      onEdit={(id) => {
        const account = accounts.find((a) => a.id === id);
        if (account) setEdit({ id, draft: draftOf(account), problems: {}, busy: false });
      }}
      onDraft={(draft) => setEdit((e) => (e ? { ...e, draft } : e))}
      onSave={() => void save()}
      onCancel={() => {
        if (edit) close(edit.id);
      }}
    />
  );
}
