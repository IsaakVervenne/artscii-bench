// `media-input`: the sample went in through the page's file input; the frames after it must change
// and look like the sample (correlate.ts), clearly more than the piece's own frames without the file do. Fails
// without a file input. n/a outside the media tier, which the server records.
//
// The baseline matters: the scene is lopsided and low-frequency, so a piece that only animates (a bright blob on its
// way around the screen) matches it by chance in some frames. Without the file it matches it just as often.
import {
  MEDIA_FAIL_BELOW,
  MEDIA_MIN_CHANGED_SHARE,
  MEDIA_MIN_GAIN,
  MEDIA_WARN_BELOW,
} from '@artscii/shared/checks';
import type { SampleKind } from '../../input/samples.ts';
import { isMissing, outcome, round, type RuntimeCheck } from '../evidence.ts';
import { changedShare } from '../pixels.ts';
import { sampleCorrelation } from './correlate.ts';

export const mediaInput: RuntimeCheck = (e) => {
  if (isMissing(e.media)) return outcome('media-input', 'warn', null, { missing: e.media.missing });
  const m = e.media;
  // What the piece scores against a sample without having it: the idle run's stills and the still before the feed.
  const withoutFile = (sample: SampleKind) =>
    Math.max(...[m.before, ...e.stills].map((s) => sampleCorrelation(s.image, sample).r));
  if (m.fileInputs === 0) {
    return outcome('media-input', 'fail', null, {
      fileInputs: 0,
      reason: 'the page has no <input type="file"> to receive the sample',
    });
  }
  const attempts = m.attempts.map((a) => ({
    sample: a.sample,
    feedAtMs: a.feedAtMs,
    ...(a.error ? { error: a.error } : {}),
    // The still before the feed, against the same sample: what a page that ignores the file scores.
    before: round(sampleCorrelation(m.before.image, a.sample).r, 3),
    withoutFile: round(withoutFile(a.sample), 3),
    frames: a.stills.map((s) => {
      const c = sampleCorrelation(s.image, a.sample);
      return {
        atMs: s.atMs,
        changed: round(changedShare(m.before.image, s.image), 5),
        correlation: round(c.r, 3),
        fit: c.fit,
        sceneTimeS: c.sceneTimeS,
      };
    }),
  }));
  const common = { fileInputs: m.fileInputs, accept: m.accept, attempts };
  if (attempts.every((a) => a.frames.length === 0)) {
    return outcome('media-input', 'warn', null, {
      ...common,
      missing: 'the sample could not be set on the file input',
    });
  }
  const frames = attempts.flatMap((a) =>
    a.frames.map((f) => ({
      ...f,
      sample: a.sample,
      gain: round(f.correlation - a.withoutFile, 3),
    })),
  );
  const changed = frames.filter((f) => f.changed >= MEDIA_MIN_CHANGED_SHARE);
  if (changed.length === 0) {
    return outcome('media-input', 'fail', null, {
      ...common,
      reason: `under ${MEDIA_MIN_CHANGED_SHARE * 100} % of the pixels changed after the sample was fed`,
    });
  }
  // The image and the video have their own baselines: the best frame is the closest match among those that beat
  // theirs, or the closest match at all when none does.
  const gained = changed.filter((f) => f.gain >= MEDIA_MIN_GAIN);
  const best = (gained.length > 0 ? gained : changed).reduce((a, b) =>
    b.correlation > a.correlation ? b : a,
  );
  const status =
    best.correlation < MEDIA_FAIL_BELOW || best.gain < MEDIA_MIN_GAIN
      ? 'fail'
      : best.correlation < MEDIA_WARN_BELOW
        ? 'warn'
        : 'pass';
  return outcome('media-input', status, best.correlation, {
    ...common,
    best: {
      sample: best.sample,
      atMs: best.atMs,
      fit: best.fit,
      sceneTimeS: best.sceneTimeS,
      gain: best.gain,
    },
    thresholds: { fail: MEDIA_FAIL_BELOW, warn: MEDIA_WARN_BELOW, gain: MEDIA_MIN_GAIN },
    ...(best.correlation >= MEDIA_FAIL_BELOW && best.gain < MEDIA_MIN_GAIN
      ? { reason: 'the piece looks as much like the sample without the file' }
      : {}),
  });
};
