import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { isRenderUrl, OUTPUT_IFRAME_SANDBOX, renderUrlApiPath } from '@artscii/shared/render';
import './OutputFrame.css';

interface SandboxedIframeProps {
  src: string;
  title: string;
}

/**
 * The only way the UI shows a model output. The sandbox comes from the shared constant and never grants
 * same-origin access: the output is untrusted code (AGENTS.md). `allow=""` grants no device features, fullscreen
 * included: the parent page puts the frame's wrapper in fullscreen (OutputFrame), so a piece can never take the
 * screen or keep it on its own.
 */
export function SandboxedIframe({ src, title }: SandboxedIframeProps) {
  return (
    <iframe
      className="output-frame__iframe"
      sandbox={OUTPUT_IFRAME_SANDBOX}
      allow=""
      referrerPolicy="no-referrer"
      src={src}
      title={title}
    />
  );
}

type FrameState =
  { kind: 'loading' } | { kind: 'ready'; url: string } | { kind: 'error'; message: string };

/**
 * Either an output id, or the API path that mints the render URL. Scoring mode passes a handle path, so the
 * output id never reaches the browser there (ADR 0008).
 */
type OutputFrameProps = {
  title: string;
  /** The caption, when it should carry markup (ids); defaults to the title. */
  caption?: ReactNode;
} & ({ outputId: string } | { renderUrlPath: string });

/** How long the fullscreen controls stay after the last pointer movement or key press, like a video player. */
export const CONTROLS_HIDE_MS = 2000;

/** `f` without a modifier toggles fullscreen; Ctrl+F and friends stay the browser's. */
function isFullscreenKey(e: KeyboardEvent<HTMLElement>): boolean {
  return (e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat;
}

/** Fetches a fresh signed render URL and shows the output in the sandboxed iframe. */
export function OutputFrame(props: OutputFrameProps) {
  const { title, caption } = props;
  const source = 'renderUrlPath' in props ? props.renderUrlPath : renderUrlApiPath(props.outputId);
  const [state, setState] = useState<FrameState>({ kind: 'loading' });
  // Render URLs expire after a few minutes; Reload mints a new one, which also restarts the piece.
  const [reloads, setReloads] = useState(0);
  const reload = () => setReloads((n) => n + 1);

  const stageRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsShown, setControlsShown] = useState(false);
  // Mirrors controlsShown for event handlers that run before React renders the last update.
  const controlsShownRef = useRef(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const swallowClick = useRef(false);

  const setControls = useCallback((shown: boolean) => {
    controlsShownRef.current = shown;
    setControlsShown(shown);
  }, []);

  const showControls = useCallback(() => {
    setControls(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setControls(false), CONTROLS_HIDE_MS);
  }, [setControls]);

  useEffect(() => {
    const abort = new AbortController();
    fetch(source, { signal: abort.signal })
      .then(async (res) => {
        const body: unknown = res.ok ? await res.json() : null;
        if (isRenderUrl(body)) setState({ kind: 'ready', url: body.url });
        else
          setState({
            kind: 'error',
            message: res.ok
              ? 'The server sent an unexpected answer. Reload the page.'
              : `This output could not be opened (HTTP ${res.status}). Go back and open it again.`,
          });
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setState({
            kind: 'error',
            message: 'Server not reachable. Start it with npm run dev, then press Reload.',
          });
        }
      });
    return () => abort.abort();
  }, [source, reloads]);

  // Esc is the browser's own way out, so the page learns about every change from this event, not the buttons.
  useEffect(() => {
    const onChange = () => {
      const stage = stageRef.current;
      const on = stage !== null && document.fullscreenElement === stage;
      setFullscreen(on);
      if (on) {
        showControls();
        return;
      }
      window.clearTimeout(hideTimer.current);
      setControls(false);
      // The overlay's Exit button is about to go away; hand the focus back to the button that opened it.
      const active = document.activeElement;
      if (stage?.contains(active) && active?.tagName !== 'IFRAME' && active !== stage) {
        toggleRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      window.clearTimeout(hideTimer.current);
    };
  }, [showControls, setControls]);

  const toggleFullscreen = () => {
    const stage = stageRef.current;
    if (!stage) return;
    if (document.fullscreenElement === stage) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    // A refusal (no user gesture, a policy) leaves the page as it was; the button stays to try again.
    stage.requestFullscreen({ navigationUI: 'hide' }).then(
      // On the stage, `f` and Esc work at once and keys show the controls; a click into the piece moves the
      // focus into the frame, where Esc still leaves.
      () => stage.focus({ preventScroll: true }),
      () => undefined,
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (fullscreen) showControls();
    if (!isFullscreenKey(e)) return;
    e.preventDefault();
    toggleFullscreen();
  };

  // A cross-origin frame keeps its pointer events from this page, so only movement over the controls (and over
  // the stage while no frame covers it) can bring them back. A touch on hidden controls only shows them, so a
  // tap cannot hit Exit or Reload unseen.
  const onControlsPointerDown = (e: PointerEvent<HTMLElement>) => {
    swallowClick.current = e.pointerType !== 'mouse' && !controlsShownRef.current;
    showControls();
  };
  const onControlsClickCapture = (e: MouseEvent<HTMLElement>) => {
    if (swallowClick.current) {
      e.preventDefault();
      e.stopPropagation();
    }
    swallowClick.current = false;
  };

  // Without the Fullscreen API (an iPhone, a frame that forbids it) the button stays, disabled, with the reason.
  const canFullscreen = typeof document === 'undefined' || document.fullscreenEnabled;

  return (
    <figure className="output-frame" onKeyDown={onKeyDown}>
      <div className="output-frame__viewport">
        <div
          ref={stageRef}
          className="output-frame__stage"
          tabIndex={0}
          role="group"
          aria-label={title}
          aria-keyshortcuts="F"
          data-controls={controlsShown ? 'shown' : 'hidden'}
          onPointerMove={fullscreen ? showControls : undefined}
        >
          {state.kind === 'ready' ? (
            <SandboxedIframe key={state.url} src={state.url} title={title} />
          ) : (
            <p className="output-frame__status" role="status">
              {state.kind === 'loading' ? 'Loading the output…' : state.message}
            </p>
          )}
          {fullscreen && (
            <div
              className="output-frame__controls"
              onPointerMove={showControls}
              onPointerDown={onControlsPointerDown}
              onClickCapture={onControlsClickCapture}
            >
              <button type="button" onClick={toggleFullscreen} aria-keyshortcuts="F">
                Exit fullscreen
              </button>
              <button type="button" onClick={reload}>
                Reload
              </button>
            </div>
          )}
        </div>
      </div>
      <figcaption>
        <span>{caption ?? title}</span>
        <div className="output-frame__actions">
          <button type="button" onClick={reload}>
            Reload
          </button>
          <button
            ref={toggleRef}
            type="button"
            onClick={toggleFullscreen}
            disabled={!canFullscreen}
            aria-keyshortcuts="F"
            title={
              canFullscreen
                ? 'Fullscreen (F). Esc leaves.'
                : 'This browser does not allow fullscreen here.'
            }
          >
            Fullscreen
          </button>
        </div>
      </figcaption>
    </figure>
  );
}
