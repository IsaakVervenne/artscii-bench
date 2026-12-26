import { useState } from 'react';
import { FAMILIES, type Family } from '@artscii/shared/runs';
import {
  settingDefinition,
  type HoldoutJudge,
  type HostOption,
  type JudgeMember,
  type SettingKey,
} from '@artscii/shared/settings';
import { parseAccounts } from './form.ts';

const MAX_PANEL = 4;

/** A comma-separated list, with its own text so a typed comma does not vanish before the next label. */
function AccountsInput({
  id,
  value,
  onChange,
}: {
  id: string;
  value: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const [text, setText] = useState(value.join(', '));
  // Follow a value changed from outside (a reset), but not the reformatting of what is being typed.
  const shown = parseAccounts(text).join(',') === value.join(',') ? text : value.join(', ');
  return (
    <input
      id={id}
      type="text"
      value={shown}
      placeholder="Claude 1, Claude 2"
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseAccounts(e.target.value));
      }}
    />
  );
}

function MemberEditor({
  id,
  member,
  onChange,
}: {
  id: string;
  member: JudgeMember;
  onChange: (next: JudgeMember) => void;
}) {
  return (
    <div className="settings__member">
      <label>
        Family{' '}
        <select
          value={member.family}
          onChange={(e) => onChange({ ...member, family: e.target.value as Family })}
        >
          {FAMILIES.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model{' '}
        <input
          type="text"
          value={member.model}
          placeholder="claude-opus-5-5"
          onChange={(e) => onChange({ ...member, model: e.target.value })}
        />
      </label>
      <label>
        Level{' '}
        <input
          type="text"
          size={8}
          value={member.level}
          placeholder="high"
          onChange={(e) => onChange({ ...member, level: e.target.value })}
        />
      </label>
      <span className="settings__accounts">
        <label htmlFor={`${id}-accounts`}>Accounts, in order</label>
        <AccountsInput
          id={`${id}-accounts`}
          value={member.accounts}
          onChange={(accounts) => onChange({ ...member, accounts })}
        />
      </span>
    </div>
  );
}

const NEW_MEMBER: JudgeMember = { family: 'claude', model: '', level: 'high', accounts: [] };

export interface SettingFieldProps {
  id: string;
  settingKey: SettingKey;
  value: unknown;
  hosts: readonly HostOption[];
  onChange: (next: unknown) => void;
}

/** The input for one setting, picked from its definition's `input`. */
export function SettingField({ id, settingKey, value, hosts, onChange }: SettingFieldProps) {
  const input = settingDefinition(settingKey).input;
  switch (input.kind) {
    case 'enum':
      return (
        <select id={id} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {input.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
    case 'boolean':
      return (
        <label className="settings__check">
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            onChange={(e) => onChange(e.target.checked)}
          />{' '}
          {value === true ? 'on' : 'off'}
        </label>
      );
    case 'number':
      return (
        <span>
          <input
            id={id}
            type="number"
            min={input.min}
            max={input.max}
            step={input.step}
            // An empty field sends null, which the server answers with the allowed range.
            value={typeof value === 'number' && Number.isFinite(value) ? value : ''}
            onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
          />
          {input.unit ? ` ${input.unit}` : null}
        </span>
      );
    case 'host': {
      const known = hosts.some((h) => h.id === value);
      return (
        <select
          id={id}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
        >
          <option value="">Choose at each launch</option>
          {hosts.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name} ({h.kind})
            </option>
          ))}
          {typeof value === 'string' && !known ? (
            <option value={value}>{value} (not registered)</option>
          ) : null}
        </select>
      );
    }
    case 'effort':
      return (
        <input
          id={id}
          type="text"
          size={16}
          value={typeof value === 'string' ? value : ''}
          placeholder="provider default"
          // Empty is the provider's default; the server trims and checks the rest.
          onChange={(e) => onChange(e.target.value.trim() === '' ? null : e.target.value)}
        />
      );
    case 'accounts':
      return (
        <AccountsInput id={id} value={value as string[]} onChange={(next) => onChange(next)} />
      );
    case 'panel': {
      const panel = value as JudgeMember[];
      return (
        <div className="settings__panel" id={id}>
          {panel.map((member, i) => (
            <div key={i} className="settings__panel-row">
              <MemberEditor
                id={`${id}-${i}`}
                member={member}
                onChange={(next) => onChange(panel.map((m, j) => (j === i ? next : m)))}
              />
              <button
                type="button"
                disabled={panel.length <= 1}
                onClick={() => onChange(panel.filter((_, j) => j !== i))}
              >
                Remove member
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={panel.length >= MAX_PANEL}
            onClick={() => onChange([...panel, NEW_MEMBER])}
          >
            Add member
          </button>
        </div>
      );
    }
    case 'holdout': {
      const judge = value as HoldoutJudge;
      const asModel: JudgeMember =
        judge.kind === 'model'
          ? judge
          : { family: 'claude', model: 'claude-sonnet-5-5', level: 'high', accounts: ['Claude 1'] };
      return (
        <div className="settings__panel" id={id}>
          <div className="settings__row">
            <label>
              <input
                type="radio"
                name={`${id}-kind`}
                checked={judge.kind === 'human'}
                onChange={() => onChange({ kind: 'human' })}
              />{' '}
              Me
            </label>
            <label>
              <input
                type="radio"
                name={`${id}-kind`}
                checked={judge.kind === 'model'}
                onChange={() => onChange({ kind: 'model', ...asModel })}
              />{' '}
              A model
            </label>
          </div>
          {judge.kind === 'model' ? (
            <MemberEditor
              id={`${id}-model`}
              member={judge}
              onChange={(next) => onChange({ kind: 'model', ...next })}
            />
          ) : null}
        </div>
      );
    }
  }
}
