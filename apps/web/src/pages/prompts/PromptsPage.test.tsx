import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  LibraryVariant,
  LibraryVersion,
  LibraryVersionDetail,
} from '@artscii/shared/prompt-library';
import { parseRoute, promptVersionHref } from '../../routes.ts';
import {
  pickVariant,
  PromptList,
  PromptsPage,
  PromptVersionPage,
  PromptVersionView,
  versionResultsHref,
} from './PromptsPage.tsx';

const version = (over: Partial<LibraryVersion> = {}): LibraryVersion => ({
  label: 'tulip-bloom@v1',
  slug: 'tulip-bloom',
  version: 1,
  title: 'Tulip bloom',
  tier: 'animated',
  preambleVersion: 1,
  sha256: 'b'.repeat(64),
  releasedAt: '2026-11-26T15:52:06.695Z',
  runs: { agentic: 3, 'one-shot': 0 },
  ...over,
});

const variant = (key: string, over: Partial<LibraryVariant> = {}): LibraryVariant => ({
  key,
  mode: key === 'one-shot' ? 'one-shot' : 'agentic',
  text: `Rules.\n\n${key}\n\nGrow a bouquet.\n`,
  sha256: key.length.toString(16).padStart(2, '0').repeat(32),
  runs: 0,
  isDefault: false,
  ...over,
});

const detail = (over: Partial<LibraryVersionDetail> = {}): LibraryVersionDetail => ({
  ...version(),
  params: { duration_s: 12, size_limit_kb: 150, viewports: ['1280x720', '1080x1920'] },
  checks: { animates: 'required', interaction: 'n/a' },
  variants: [
    variant('agentic/web-on/subagents-on'),
    variant('agentic/web-on/subagents-off', { isDefault: true, runs: 2 }),
    variant('one-shot', { runs: 1 }),
  ],
  unmatchedRuns: 0,
  ...over,
});

/** The decoded href of every link in the markup. */
const hrefs = (html: string) =>
  [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));

describe('prompts page', () => {
  it('shows a loading state before data arrives', () => {
    expect(renderToStaticMarkup(<PromptsPage />)).toContain('Loading the prompts…');
    expect(
      renderToStaticMarkup(<PromptVersionPage label="tulip-bloom@v1" variant={null} />),
    ).toContain('Loading the prompt…');
  });

  it('lists every version with its title, tier, preamble, release and runs per mode', () => {
    const html = renderToStaticMarkup(
      <PromptList
        versions={[
          version(),
          version({
            label: 'koi-pond@v2',
            slug: 'koi-pond',
            version: 2,
            title: 'Koi pond',
            tier: 'interactive',
            preambleVersion: 2,
            runs: { agentic: 0, 'one-shot': 4 },
          }),
        ]}
      />,
    );
    for (const text of ['tulip-bloom@v1', 'Tulip bloom', 'animated', 'koi-pond@v2', 'Koi pond']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('v2');
    expect(html).toContain('3 agentic');
    expect(html).toContain('0 one-shot');
    expect(html).toContain('4 one-shot');
    // A version link, and a results link only for a mode that has runs.
    expect(hrefs(html)).toEqual([
      promptVersionHref('tulip-bloom@v1'),
      versionResultsHref('tulip-bloom@v1', 'agentic'),
      promptVersionHref('koi-pond@v2'),
      versionResultsHref('koi-pond@v2', 'one-shot'),
    ]);
  });

  it('links to the results narrowed to that version and mode', () => {
    expect(parseRoute(versionResultsHref('koi-pond@v2', 'one-shot'))).toEqual({
      page: 'results',
      filter: { mode: 'one-shot', round: 0, only: 'koi-pond@v2' },
      cell: null,
    });
  });

  it('says how to release a version when none is released', () => {
    expect(renderToStaticMarkup(<PromptList versions={[]} />)).toContain('npm run prompts:release');
  });
});

describe('prompt version view', () => {
  it('shows the default variant when the URL names none or an unknown one', () => {
    const variants = detail().variants;
    expect(pickVariant(variants, null)?.key).toBe('agentic/web-on/subagents-off');
    expect(pickVariant(variants, 'nope')?.key).toBe('agentic/web-on/subagents-off');
    expect(pickVariant(variants, 'one-shot')?.key).toBe('one-shot');
    expect(pickVariant([variant('a'), variant('b')], null)?.key).toBe('a');
  });

  it('shows the facts, every variant with its runs, and the picked text with its hash', () => {
    const d = detail();
    const html = renderToStaticMarkup(<PromptVersionView detail={d} variantKey="one-shot" />);
    expect(html).toContain('Tulip bloom');
    expect(html).toContain('12 s');
    expect(html).toContain('150 KB');
    expect(html).toContain('1280x720, 1080x1920');
    expect(html).toContain('animates');
    expect(html).not.toContain('interaction');
    expect(html).toContain(d.sha256);
    // Every variant is a link to itself, the picked one marked.
    for (const v of d.variants) expect(hrefs(html)).toContain(promptVersionHref(d.label, v.key));
    expect(html).toMatch(/aria-current="true"[^>]*>one-shot</);
    // A key breaks only after a slash, so a 46-character v2 key fits a phone.
    expect(html).toContain('>agentic/<wbr/>web-on/<wbr/>subagents-off</a>');
    expect(html).toContain('default · 2 finished runs');
    // The picked variant's own text and hash, not the default's.
    const oneShot = d.variants[2]!;
    expect(html).toContain(oneShot.sha256);
    expect(html).toContain('<pre class="prompts__text" aria-label="Composed text of one-shot">');
    expect(html).toContain('Rules.\n\none-shot\n\nGrow a bouquet.\n</pre>');
    expect(hrefs(html)).toContain(versionResultsHref(d.label, 'one-shot'));
  });

  it('renders prompt text as text, never as HTML', () => {
    const text = '<script>alert(1)</script>\n<b onclick="x()">bold</b> & <!-- c -->\n';
    const html = renderToStaticMarkup(
      <PromptVersionView
        detail={detail({ variants: [variant('one-shot', { text, isDefault: true })] })}
        variantKey={null}
      />,
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b ');
    expect(html).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;\n&lt;b onclick=&quot;x()&quot;&gt;bold&lt;/b&gt; &amp; &lt;!-- c --&gt;\n</pre>',
    );
  });

  it('warns when runs recorded a hash that no variant has', () => {
    const quiet = renderToStaticMarkup(<PromptVersionView detail={detail()} variantKey={null} />);
    expect(quiet).not.toContain('no variant');
    const html = renderToStaticMarkup(
      <PromptVersionView detail={detail({ unmatchedRuns: 2 })} variantKey={null} />,
    );
    expect(html).toContain(
      '2 finished runs of this version recorded a composed hash that no variant',
    );
  });
});
