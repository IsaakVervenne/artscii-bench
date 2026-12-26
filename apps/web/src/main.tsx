import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { applyTheme, storedTheme } from './theme.ts';
import './themes/tokens.css';
import './themes/fonts.ts';
import './themes/panel.css';
import './themes/wire.css';
import './themes/wide.css';
import './styles.css';

// Before the first render, so the page does not draw in one theme and then switch.
applyTheme(storedTheme());

const root = document.getElementById('root');
if (!root) throw new Error('index.html lost its #root element');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
