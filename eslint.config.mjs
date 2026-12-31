import { FlatCompat } from '@eslint/eslintrc';
import { fileURLToPath } from 'node:url';
import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

const compat = new FlatCompat({baseDirectory: fileURLToPath(new URL('.', import.meta.url))});
export default [
  {
    ignores: ['.next/**', '.next-dev/**', 'dist/**', 'node_modules/**', 'out/**', 'build/**'],
  },
  ...compat.extends('next/core-web-vitals').map(config=>({...config,files:['**/*.{js,jsx,ts,tsx,mjs,cjs}']})),
  {
    files: ['**/*.rules'],
    plugins: {
      '@firebase/security-rules': firebaseRulesPlugin,
    },
    languageOptions: {
      parser: firebaseRulesPlugin.parser,
    },
    rules: {
      '@firebase/security-rules/no-open-reads': 'error',
      '@firebase/security-rules/no-open-writes': 'error',
      '@firebase/security-rules/no-redundant-matches': 'error',
    },
  },
];
