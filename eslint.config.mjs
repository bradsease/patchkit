import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import js from '@eslint/js';
import globals from 'globals';

export default defineConfig([
  {
    ignores: [
      'app.js',
      'node_modules/**',
      'specs/**',
      'design/**',
      'wasm-parsers/**',
      'src/formats/wasm-binary.ts',
    ],
  },
  js.configs.recommended,
  {
    rules: {
      eqeqeq: 'error',
      'no-implicit-coercion': 'error',
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: { globals: globals.browser },
    rules: {
      'no-console': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      'no-restricted-syntax': [
        'error',
        {
          // consistent-type-assertions exempts const assertions.
          selector: 'TSAsExpression, TSTypeAssertion',
          message:
            'Use inference, a type annotation, satisfies or narrowing instead of a type assertion.',
        },
        {
          selector: '[definite=true]',
          message:
            'Initialize the value or check it before use instead of asserting definite assignment.',
        },
      ],
    },
  },
  {
    files: ['tests/**/*.js', 'scripts/**/*.mjs', 'eslint.config.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
]);
