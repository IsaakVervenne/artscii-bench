# Sample media

The files the capture worker feeds a media-tier piece through its `<input type="file">` (the
`media-input` check). The worker hands the browser no other file.

| File | What | Size |
|---|---|---|
| `scene-still.png` | 640x360 PNG: a warm disc upper left, a white post and a cyan bar lower right, on a dark field | 7 KB |
| `scene-clip.webm` | 4 s, 320x180, 15 fps VP9 WebM of the same scene; the disc swings right and back once | 40 KB |

**Origin.** Both are drawn by code, not taken from anywhere: the scene is `sceneRgb()` in
`workers/capture/src/input/samples.ts`, and `workers/capture/scripts/make-samples.ts` renders it and lets Chromium
encode it (a canvas for the PNG, MediaRecorder for the WebM). Made for ArtSCII on 2026-12-02; no third-party
material, so they may live in git. Bad Apple and other copyrighted clips stay local files, never in git.

**Why this scene.** It is low-frequency and lopsided. `media-input` compares a 32-column luminance grid of the
piece's frames with the same scene evaluated in code, so an ASCII rendering of the sample still matches it, while
a centred piece that ignores the file does not. The check needs no video decoder for that.

**Remaking them.** Change `sceneRgb()` or `SAMPLES` only together with the check's version (`media-input` in
`packages/shared/src/checks.ts`), then run the script where Playwright's Chromium is installed:

```sh
node workers/capture/scripts/make-samples.ts            # writes into assets/samples/
```

The encoder runs in real time, so the bytes differ per run; the script checks that the PNG holds the scene pixel
for pixel and that the WebM plays 4 s and its frame at 2 s matches the scene. Keep both files small (well under
a few hundred KB) and WebM rather than MP4: Playwright's headless Chromium has no H.264 decoder.
