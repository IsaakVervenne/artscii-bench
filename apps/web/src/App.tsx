import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { AuthSession } from '@artscii/shared/auth';
import { HEALTH_PATH, isHealth } from '@artscii/shared/health';
import { BoardPage } from './pages/board/BoardPage.tsx';
import { ExportPage } from './pages/export/ExportPage.tsx';
import { LaunchPage } from './pages/launch/LaunchPage.tsx';
import { ManualRunPage } from './pages/manual-run/ManualRunPage.tsx';
import { OutputPage } from './pages/output/OutputPage.tsx';
import { PromptsPage, PromptVersionPage } from './pages/prompts/PromptsPage.tsx';
import { RunList } from './pages/output/RunList.tsx';
import { ResultsPage } from './pages/results/ResultsPage.tsx';
import { ScoringPage } from './pages/scoring/ScoringPage.tsx';
import { SettingsPage } from './pages/settings/SettingsPage.tsx';
import { RenderProbe } from './pages/sign-in/RenderProbe.tsx';
import { fetchSession, UNAUTHORIZED_EVENT } from './pages/sign-in/session.ts';
import { SignInPage } from './pages/sign-in/SignInPage.tsx';
import { ThemeDecor } from './components/ThemeDecor.tsx';
import { ThemePicker } from './components/ThemePicker.tsx';
import {
  boardHref,
  homeHref,
  launchHref,
  newRunHref,
  promptsHref,
  resultsHref,
  scoringHref,
  settingsHref,
  useRoute,
  type Route,
} from './routes.ts';

type ServerState = 'checking' | 'ok' | 'down';

const MESSAGES: Record<Exclude<ServerState, 'ok'>, ReactNode> = {
  checking: 'Checking the server…',
  down: (
    <>
      Server not reachable. Start it with <code>npm run dev</code> from the repo root, then reload.
    </>
  ),
};

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case 'home':
      return <RunList />;
    case 'new-run':
      return <ManualRunPage />;
    case 'outputs':
      // A new key per id list, so going from one comparison to another starts fresh.
      return <OutputPage key={route.ids.join(',')} ids={route.ids} />;
    case 'scoring':
      return <ScoringPage seed={route.seed} />;
    case 'results':
      return <ResultsPage filter={route.filter} cell={route.cell} />;
    case 'settings':
      return <SettingsPage />;
    case 'launch':
      return <LaunchPage />;
    case 'board':
      return <BoardPage batchId={route.batchId} />;
    case 'export':
      return <ExportPage key={route.outputId} outputId={route.outputId} />;
    case 'prompts':
      return <PromptsPage />;
    case 'prompt-version':
      return <PromptVersionPage key={route.label} label={route.label} variant={route.variant} />;
    case 'unknown':
      return (
        <p>
          No page here. Go to the <a href={homeHref}>run list</a>.
        </p>
      );
  }
}

function current(route: Route, page: Route['page']): 'page' | undefined {
  // A prompt version is a part of the Prompts page, so its nav link stays marked there.
  const at = route.page === 'prompt-version' ? 'prompts' : route.page;
  return at === page ? 'page' : undefined;
}

export function App() {
  const [server, setServer] = useState<ServerState>('checking');
  const [session, setSession] = useState<AuthSession | null>(null);
  const route = useRoute();

  const loadSession = useCallback((signal?: AbortSignal) => {
    fetchSession(signal).then(setSession, () => {
      if (!signal?.aborted) setServer('down');
    });
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    fetch(HEALTH_PATH, { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: unknown) => {
        const ok = isHealth(body);
        setServer(ok ? 'ok' : 'down');
        if (ok) loadSession(abort.signal);
      })
      .catch(() => {
        if (!abort.signal.aborted) setServer('down');
      });
    return () => abort.abort();
  }, [loadSession]);

  // Any 401 from a page (session revoked, expired, signed out in another tab) brings the sign-in page back.
  useEffect(() => {
    const again = () => loadSession();
    window.addEventListener(UNAUTHORIZED_EVENT, again);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, again);
  }, [loadSession]);

  let body: ReactNode;
  if (server !== 'ok' || session === null) {
    body = <p data-server={server}>{MESSAGES[server === 'ok' ? 'checking' : server]}</p>;
  } else if (session.required && !session.signedIn) {
    body = <SignInPage onSignedIn={setSession} />;
  } else {
    body = (
      <>
        {session.renderOrigin ? <RenderProbe origin={session.renderOrigin} /> : null}
        <Page route={route} />
      </>
    );
  }

  return (
    <>
      <ThemeDecor />
      <main>
        <header className="app-header">
          <h1>
            <a href={homeHref}>ArtSCII</a>
          </h1>
          <p className="app-header__tag">
            Art made with code
            <br />
            Model benchmark · local
          </p>
          <nav>
            <a href={homeHref} aria-current={current(route, 'home')}>
              Runs
            </a>
            <a href={launchHref} aria-current={current(route, 'launch')}>
              Launch
            </a>
            <a href={boardHref} aria-current={current(route, 'board')}>
              Run board
            </a>
            <a href={newRunHref} aria-current={current(route, 'new-run')}>
              New manual run
            </a>
            <a href={scoringHref} aria-current={current(route, 'scoring')}>
              Score blind
            </a>
            <a href={resultsHref} aria-current={current(route, 'results')}>
              Results
            </a>
            <a href={promptsHref} aria-current={current(route, 'prompts')}>
              Prompts
            </a>
            <a href={settingsHref} aria-current={current(route, 'settings')}>
              Settings
            </a>
          </nav>
          <ThemePicker />
        </header>
        {body}
      </main>
    </>
  );
}
