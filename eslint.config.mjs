import nx from '@nx/eslint-plugin';
import { builtinModules } from 'node:module';

const nodeBuiltins = builtinModules.flatMap((name) =>
  name.startsWith('node:') ? [name] : [name, `node:${name}`],
);

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: ['**/dist', '**/out-tsc'],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [
            '^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$',
            '^jsonc-parser$',
          ],
          depConstraints: [
            {
              sourceTag: 'scope:core',
              onlyDependOnLibsWithTags: ['scope:shared'],
              bannedExternalImports: ['*', '!jsonc-parser'],
            },
            {
              sourceTag: 'scope:shared',
              onlyDependOnLibsWithTags: ['scope:shared'],
              bannedExternalImports: ['*'],
            },
            {
              sourceTag: 'scope:blockchain',
              onlyDependOnLibsWithTags: ['scope:core', 'scope:shared'],
            },
            {
              sourceTag: 'scope:blockchain-bsc',
              onlyDependOnLibsWithTags: [
                'scope:blockchain',
                'scope:core',
                'scope:shared',
              ],
            },
            {
              sourceTag: 'scope:blockchain-ergo',
              onlyDependOnLibsWithTags: [
                'scope:blockchain',
                'scope:core',
                'scope:shared',
              ],
            },
            {
              sourceTag: 'scope:gateway',
              onlyDependOnLibsWithTags: [
                'scope:core',
                'scope:blockchain',
                'scope:blockchain-bsc',
                'scope:blockchain-ergo',
                'scope:shared',
              ],
            },
            {
              sourceTag: 'scope:dashboard',
              onlyDependOnLibsWithTags: ['scope:shared'],
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'libs/core/**/*.ts',
      'libs/blockchain/**/*.ts',
      'libs/shared-types/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: nodeBuiltins,
          patterns: ['node:*'],
        },
      ],
    },
  },
  {
    files: [
      '**/*.ts',
      '**/*.tsx',
      '**/*.cts',
      '**/*.mts',
      '**/*.js',
      '**/*.jsx',
      '**/*.cjs',
      '**/*.mjs',
    ],
    // Override or add rules here
    rules: {
      curly: ['error', 'all'],
      'no-nested-ternary': 'error',
    },
  },
];
