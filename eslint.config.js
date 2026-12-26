import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  // spikes/ holds one-off scripts and recorded fixtures kept as evidence, not maintained code.
  globalIgnores(['**/dist/', '**/coverage/', 'data/', 'outputs/', 'screenshots/', 'spikes/']),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  {
    // Page scripts of the runtime checks: plain browser scripts, read as text and wrapped into one init
    // script by checks/collect.ts, which calls their top-level `artscii*` function.
    files: ['workers/capture/src/**/*.page.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { varsIgnorePattern: '^artscii' }],
    },
  },
]);
