import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const browserGlobals = Object.fromEntries(
  [
    'window', 'document', 'navigator', 'location', 'sessionStorage', 'localStorage',
    'fetch', 'FormData', 'Response', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'confirm', 'console', 'google',
  ].map((name) => [name, 'readonly']),
);

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/.next/**', '**/next-env.d.ts', 'docs/model/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // The operator console is plain browser JavaScript with no build step.
    files: ['packages/api/console/**/*.js'],
    languageOptions: { sourceType: 'script', globals: browserGlobals },
    rules: { '@typescript-eslint/no-unused-vars': 'off' },
  },
  {
    // Next.js dashboard imported from v0.
    files: ['**/packages/dashboard/**/*.{js,mjs,ts,tsx}'],
    languageOptions: {
      globals: { ...browserGlobals, process: 'readonly' },
    },
    rules: { '@typescript-eslint/no-unused-vars': 'warn' },
  },
  {
    // The account-connector extension: browser modules plus the WebExtension API.
    files: ['extension/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...browserGlobals, chrome: 'readonly', URL: 'readonly' },
    },
  },
);
