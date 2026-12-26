// One OutputFrame in the app's own stylesheets, for OutputFrame.browser.test.ts. `?theme=<id>` picks the theme.
import { createRoot } from 'react-dom/client';
import { applyTheme, isTheme } from '../../theme.ts';
import '../../themes/tokens.css';
import '../../themes/panel.css';
import '../../themes/wire.css';
import '../../themes/wide.css';
import '../../styles.css';
import { OutputFrame } from '../OutputFrame.tsx';

const theme = new URLSearchParams(location.search).get('theme');
applyTheme(isTheme(theme) ? theme : 'plain');

const root = document.getElementById('root');
if (!root) throw new Error('the fixture lost its #root element');

createRoot(root).render(
  <main>
    <p>Above the frame.</p>
    <OutputFrame outputId="fixture-piece" title="Fixture piece" />
    <p>Below the frame.</p>
  </main>,
);
