// Scripted input for the interactive and media tiers: pointer moves and clicks along a fixed path, and the
// self-made samples of assets/samples/ through the page's file input. Both go through the DevTools protocol, so
// the page gets trusted events and a file, and nothing it could call back into.
export {
  driveSegment,
  pathPoint,
  MOVE_INTERVAL_MS,
  type Point,
  type SegmentReport,
} from './pointer.ts';
export { feedSample, findFileInputs, type FileInput } from './file-input.ts';
export {
  renderScene,
  sampleCorrelationTimes,
  samplePath,
  SAMPLES,
  samplesFor,
  sceneRgb,
  SCENE_ASPECT,
  type Sample,
  type SampleKind,
} from './samples.ts';
