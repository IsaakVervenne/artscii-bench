import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ClipInfo, ExportJobInfo, ExportView } from '@artscii/shared/exports';
import {
  ExportClips,
  ExportForm,
  ExportJobs,
  ExportPage,
  draftProblem,
  type ExportDraft,
} from './ExportPage.tsx';

const noop = () => undefined;

const job = (over: Partial<ExportJobInfo> = {}): ExportJobInfo => ({
  jobId: '01JOBAAAAAAAAAAAAAAAAAAAAA',
  status: 'done',
  kinds: ['mp4', 'tiktok'],
  durationMs: 12000,
  titleCard: true,
  attempts: 1,
  error: null,
  createdAt: '2026-12-02T10:00:00.000Z',
  updatedAt: '2026-12-02T10:01:00.000Z',
  ...over,
});

const clip = (over: Partial<ClipInfo> = {}): ClipInfo => ({
  captureId: '01CLIPAAAAAAAAAAAAAAAAAAAA',
  jobId: '01JOBAAAAAAAAAAAAAAAAAAAAA',
  kind: 'tiktok',
  viewport: '1080x1920',
  width: 1080,
  height: 1920,
  durationMs: 12000,
  clock: 'realtime',
  bytes: 6_200_000,
  createdAt: '2026-12-02T10:01:00.000Z',
  titleCard: true,
  exportName: 'tulip-bloom-v1-tiktok-9x16-01CLIPAAAAAAAAAAAAAAAAAAAA.mp4',
  exported: false,
  ...over,
});

const view = (over: Partial<ExportView> = {}): ExportView => ({
  output: {
    id: '01OUTAAAAAAAAAAAAAAAAAAAAA',
    promptLabel: 'tulip-bloom@v1',
    promptTitle: 'Tulip bloom',
    targetLabel: 'Claude Opus 5.5 high',
    model: 'claude-opus-5-5',
    durationS: 12,
  },
  defaultDurationS: 12,
  titleCard: { title: 'Tulip bloom', subtitle: 'Claude Opus 5.5 high' },
  jobs: [],
  clips: [],
  ...over,
});

const draft: ExportDraft = { kinds: ['mp4', 'tiktok'], durationS: '12', titleCard: false };

describe('draftProblem', () => {
  it('asks for a format and a whole number of seconds within the limits', () => {
    expect(draftProblem(draft)).toBeNull();
    expect(draftProblem({ ...draft, kinds: [] })).toMatch(/at least one format/);
    for (const durationS of ['0', '31', '2.5', '', 'ten']) {
      expect(draftProblem({ ...draft, durationS }), durationS).toMatch(/from 1 to 30/);
    }
  });
});

describe('export form', () => {
  const form = (props: Partial<Parameters<typeof ExportForm>[0]> = {}) =>
    renderToStaticMarkup(
      <ExportForm
        view={view()}
        draft={draft}
        busy={false}
        problem={null}
        onChange={noop}
        onSubmit={noop}
        {...props}
      />,
    );

  it('offers the three formats with their sizes, the loop length and the title card text', () => {
    const html = form();
    expect(html).toContain('GIF');
    expect(html).toContain('640×360, 15 fps');
    expect(html).toContain('1280×720, 30 fps');
    expect(html).toContain('9:16 TikTok');
    expect(html).toContain('1080×1920, 30 fps');
    expect(html).toContain('The prompt&#x27;s loop is 12 s.');
    expect(html).toContain('“Tulip bloom” and “Claude Opus 5.5 high” for 2 s before the piece');
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it('says when the prompt has no loop length', () => {
    const html = form({
      view: view({ output: { ...view().output, durationS: null }, defaultDurationS: 8 }),
    });
    expect(html).toContain('The prompt sets no loop length; 8 s by default.');
  });

  it('disables Record next to the reason while the draft is invalid or a recording is open', () => {
    const invalid = form({ draft: { ...draft, kinds: [] } });
    expect(invalid).toMatch(/<button[^>]*disabled[^>]*>Record</);
    expect(invalid).toContain('Pick at least one format.');
    const open = form({ view: view({ jobs: [job({ status: 'claimed' })] }) });
    expect(open).toMatch(/<button[^>]*disabled[^>]*>Record</);
    expect(open).toContain('A recording of this output is queued or running.');
  });

  it("shows the server's refusal next to the button", () => {
    expect(form({ problem: 'An export of this output is already queued.' })).toContain(
      'An export of this output is already queued.',
    );
  });
});

describe('recordings', () => {
  it('lists jobs with the run board status markers and their errors', () => {
    const html = renderToStaticMarkup(
      <ExportJobs
        jobs={[
          job({ status: 'claimed' }),
          job({ status: 'failed', error: 'ffmpeg stopped (exit 1): no frames' }),
          job({ status: 'queued', titleCard: false }),
          job(),
        ]}
      />,
    );
    expect(html).toContain('data-status="running">recording<');
    expect(html).toContain('data-status="failed">failed<');
    expect(html).toContain('data-status="queued">queued<');
    expect(html).toContain('data-status="done">done<');
    expect(html).toContain('ffmpeg stopped (exit 1): no frames');
    expect(html).toContain('MP4, 9:16 TikTok, title card');
    expect(html).toContain('12 s');
  });

  it('says when there are none', () => {
    expect(renderToStaticMarkup(<ExportJobs jobs={[]} />)).toContain('No recordings yet.');
  });
});

describe('clips', () => {
  const clips = (props: Partial<Parameters<typeof ExportClips>[0]> = {}) =>
    renderToStaticMarkup(
      <ExportClips clips={[]} exporting={null} problems={{}} onExport={noop} {...props} />,
    );

  it('offers a download and Add to exports for each clip, with a preview', () => {
    const html = clips({
      clips: [
        clip(),
        clip({ captureId: '01GIFAAAAAAAAAAAAAAAAAAAAA', kind: 'gif', width: 640, height: 360 }),
      ],
    });
    expect(html).toContain('href="/api/clips/01CLIPAAAAAAAAAAAAAAAAAAAA/download"');
    expect(html).toContain('download="tulip-bloom-v1-tiktok-9x16-01CLIPAAAAAAAAAAAAAAAAAAAA.mp4"');
    expect(html).toContain('Add to exports');
    expect(html).toContain('<video');
    expect(html).toContain('<img');
    expect(html).toContain('1080×1920');
    expect(html).toContain('with title card');
  });

  it('names the file once a clip is in exports, and shows a refusal next to its row', () => {
    const html = clips({
      clips: [clip({ exported: true })],
      problems: { '01CLIPAAAAAAAAAAAAAAAAAAAA': 'No such clip. Reload the export page.' },
    });
    expect(html).toContain(
      'In exports as tulip-bloom-v1-tiktok-9x16-01CLIPAAAAAAAAAAAAAAAAAAAA.mp4',
    );
    expect(html).not.toContain('Add to exports');
    expect(html).toContain('No such clip. Reload the export page.');
  });

  it('says when there are none', () => {
    expect(clips()).toContain('No clips yet. Record one above.');
  });
});

describe('export page', () => {
  it('shows a loading state and a way back to the output', () => {
    const html = renderToStaticMarkup(<ExportPage outputId="01OUTAAAAAAAAAAAAAAAAAAAAA" />);
    expect(html).toContain('Loading the export');
    expect(html).toContain('href="#/outputs/01OUTAAAAAAAAAAAAAAAAAAAAA"');
  });
});
