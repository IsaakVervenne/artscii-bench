import { useEffect, useState } from 'react';
import { MODES, parseVersionLabel, versionLabel, type Mode } from '@artscii/shared/prompts';
import { isOutputId } from '@artscii/shared/render';
import { DEFAULT_RESULTS_MODE, DEFAULT_RESULTS_ROUND } from '@artscii/shared/results';
import { SEED_PATTERN } from '@artscii/shared/scores';

// Hash routes: the Vite dev server and a later static build both serve index.html for `/` only, so the page
// lives after the `#` and needs no server fallback.
export type Route =
  | { page: 'home' }
  | { page: 'new-run' }
  | { page: 'outputs'; ids: string[] }
  // Without a seed the scoring page picks one and puts it in the hash, so a reload keeps the order.
  | { page: 'scoring'; seed: string | null }
  | { page: 'results'; filter: ResultsFilter; cell: ResultsCellRef | null }
  | { page: 'settings' }
  | { page: 'launch' }
  // The batch the board marks, usually the one just launched.
  | { page: 'board'; batchId: string | null }
  // GIF, MP4 and 9:16 export of one output. Not a blind view: never linked from scoring mode.
  | { page: 'export'; outputId: string }
  // The released prompt versions, and one of them with its composed text per variant.
  | { page: 'prompts' }
  | { page: 'prompt-version'; label: string; variant: string | null }
  | { page: 'unknown' };

export interface ResultsFilter {
  mode: Mode;
  round: number;
  /** Only this prompt version (`tulip-bloom@v1`), the Prompts page's link. Left out: every prompt. */
  only?: string;
}

/** The bar (prompt version and target) whose outputs the results page lists. */
export interface ResultsCellRef {
  prompt: string;
  targetId: string;
}

export const MAX_COMPARED_OUTPUTS = 4;

// The results filter and the opened bar live in the hash's query, so a bar is a plain link and a reload or
// the back button keeps the view. Values that do not parse fall back to the defaults.
function parseResults(query: string): Route {
  const params = new URLSearchParams(query);
  const mode = params.get('mode');
  const round = Number(params.get('round') ?? DEFAULT_RESULTS_ROUND);
  const prompt = params.get('prompt');
  const targetId = params.get('target');
  const only = canonicalLabel(params.get('only'));
  return {
    page: 'results',
    filter: {
      mode: MODES.includes(mode as Mode) ? (mode as Mode) : DEFAULT_RESULTS_MODE,
      round: Number.isInteger(round) && round >= 0 ? round : DEFAULT_RESULTS_ROUND,
      ...(only ? { only } : {}),
    },
    cell: prompt && targetId ? { prompt, targetId } : null,
  };
}

/** A prompt version label as the lock writes it, or null for anything else. */
function canonicalLabel(value: string | null): string | null {
  const parsed = value === null ? undefined : parseVersionLabel(value);
  return parsed ? versionLabel(parsed.slug, parsed.version) : null;
}

export function parseRoute(hash: string): Route {
  const [rawPath = '', query = ''] = hash.replace(/^#/, '').split('?', 2);
  const path = rawPath || '/';
  if (path === '/results') return parseResults(query);
  if (path === '/') return { page: 'home' };
  if (path === '/runs/new') return { page: 'new-run' };
  if (path === '/scoring') return { page: 'scoring', seed: null };
  if (path === '/settings') return { page: 'settings' };
  if (path === '/launch') return { page: 'launch' };
  if (path === '/prompts') return { page: 'prompts' };
  const promptVersion = /^\/prompts\/([^/]+)$/.exec(path);
  if (promptVersion) {
    const label = canonicalLabel(promptVersion[1]!);
    const variant = new URLSearchParams(query).get('variant');
    if (label) return { page: 'prompt-version', label, variant: variant || null };
  }
  if (path === '/board') {
    const batch = new URLSearchParams(query).get('batch');
    return { page: 'board', batchId: batch && /^[0-9A-Za-z]{1,40}$/.test(batch) ? batch : null };
  }
  const scoring = /^\/scoring\/([^/]+)$/.exec(path);
  if (scoring && SEED_PATTERN.test(scoring[1]!)) return { page: 'scoring', seed: scoring[1]! };
  const exported = /^\/export\/([^/]+)$/.exec(path);
  if (exported && isOutputId(exported[1]!)) return { page: 'export', outputId: exported[1]! };
  const outputs = /^\/outputs\/([^/]+)$/.exec(path);
  if (outputs) {
    const ids = outputs[1]!.split(',').filter(Boolean);
    if (ids.length >= 1 && ids.length <= MAX_COMPARED_OUTPUTS && ids.every(isOutputId)) {
      return { page: 'outputs', ids };
    }
  }
  return { page: 'unknown' };
}

export const homeHref = '#/';
export const newRunHref = '#/runs/new';
export const scoringHref = '#/scoring';
export function scoringSeedHref(seed: string): string {
  return `#/scoring/${seed}`;
}
export const resultsHref = '#/results';
export const settingsHref = '#/settings';
export const launchHref = '#/launch';
export const promptsHref = '#/prompts';
export function promptVersionHref(label: string, variant: string | null = null): string {
  const query = variant ? `?${new URLSearchParams({ variant }).toString()}` : '';
  return `${promptsHref}/${label}${query}`;
}
export const boardHref = '#/board';
export function boardBatchHref(batchId: string): string {
  return `${boardHref}?batch=${encodeURIComponent(batchId)}`;
}
export function resultsViewHref(filter: ResultsFilter, cell: ResultsCellRef | null = null): string {
  const params = new URLSearchParams({ mode: filter.mode, round: String(filter.round) });
  if (filter.only) params.set('only', filter.only);
  if (cell) {
    params.set('prompt', cell.prompt);
    params.set('target', cell.targetId);
  }
  return `${resultsHref}?${params.toString()}`;
}
export function outputsHref(ids: readonly string[]): string {
  return `#/outputs/${ids.join(',')}`;
}
export function exportHref(outputId: string): string {
  return `#/export/${outputId}`;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const update = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}
