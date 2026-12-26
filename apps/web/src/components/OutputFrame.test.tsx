import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OutputFrame, SandboxedIframe } from './OutputFrame.tsx';

describe('SandboxedIframe', () => {
  const html = renderToStaticMarkup(
    <SandboxedIframe src="http://127.0.0.1:8788/o/abc/?exp=1&amp;sig=x" title="A piece" />,
  );

  it('renders the exact sandbox, an empty allow list and no referrer', () => {
    expect(html).toContain('sandbox="allow-scripts allow-pointer-lock"');
    expect(html).toContain('allow=""');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).not.toMatch(/same-origin/);
    expect(html).toContain('title="A piece"');
  });

  it('gives the frame no fullscreen permission: the parent page goes fullscreen on its wrapper', () => {
    expect(html).not.toMatch(/fullscreen/i);
    expect(html.match(/ allow="[^"]*"/g)).toEqual([' allow=""']);
  });
});

describe('OutputFrame', () => {
  it('shows a loading status before the render URL arrives, and no iframe yet', () => {
    const html = renderToStaticMarkup(<OutputFrame outputId="fixture-wave" title="Wave" />);
    expect(html).toContain('Loading the output');
    expect(html).not.toContain('<iframe');
  });

  it('takes a ready-made render URL path instead of an output id, as scoring mode does', () => {
    const html = renderToStaticMarkup(
      <OutputFrame renderUrlPath="/api/scoring/render-url/h?seed=s" title="Output 1" />,
    );
    expect(html).toContain('Loading the output');
    expect(html).toContain('Output 1');
  });

  it('wraps the frame in a focusable stage and offers Fullscreen next to Reload, with the f key', () => {
    const html = renderToStaticMarkup(<OutputFrame outputId="fixture-wave" title="Wave" />);
    expect(html).toMatch(
      /<div class="output-frame__viewport"><div class="output-frame__stage" tabindex="0" role="group" aria-label="Wave" aria-keyshortcuts="F"/,
    );
    expect(html).toMatch(
      /<button type="button"[^>]*aria-keyshortcuts="F"[^>]*>Fullscreen<\/button>/,
    );
    expect(html).toMatch(/>Reload<\/button><button/);
    // The overlay controls exist only in fullscreen.
    expect(html).not.toContain('output-frame__controls');
  });
});
