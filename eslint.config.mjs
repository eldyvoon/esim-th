// @ts-check
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/**', 'src/generated/**', 'coverage/**', 'jest.config.js'] },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // No `any`, no unchecked casts, no `!`: external data is parsed (zod), everything else is typed.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Nest modules and controllers are classes with only decorators/static members.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
      // (channel, sellerSku) is unique only among placed SKUs (partial index), but Prisma still offers it as a
      // unique lookup, which would return an arbitrary row once a detached SKU shares the value.
      'no-restricted-syntax': [
        'error',
        { selector: "Property[key.name='channel_sellerSku']", message: 'Use findFirst with listingId: { not: null }; the unique index is partial.' },
      ],
      // Nest declares plain option bags (NestApplicationOptions) as classes; literals are the documented usage.
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
    },
  },
);
