const analyzerOptions = {
  parserOpts: {
    headerPattern: '^(\\w*)(?:\\(((?:(?!\\)!?: ).)*)\\))?!?: (.*)$',
    breakingHeaderPattern: '^(\\w*)(?:\\(((?:(?!\\)!?: ).)*)\\))?!: (.*)$',
    noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
  },
  releaseRules: [
    { breaking: true, release: 'major' },
    { type: 'revert', release: 'patch' },
  ],
};

export function grammarFiles({ cc, copiedGrammar, crossSpawn, lang, oxlint, runtime, testHelper }) {
  return {
    'Cargo.lock': `[[package]]\nname = "cc"\nversion = "${cc}"\n`,
    'Cargo.toml': `[package]\nname = "example-grammar"\nversion = "0.0.0"\n[dependencies]\ntree-sitter-language = "${lang}"\n[dev-dependencies]\ntest-helper = "${testHelper}"\n`,
    'bun.lock': makeBunLock({
      workspaces: {
        '': {
          name: 'example-grammar',
          devDependencies: { '@willbooster/tree-sitter-base': copiedGrammar, oxlint },
          peerDependencies: { runtime: '>=1.0.0' },
        },
      },
      packages: {
        '@willbooster/tree-sitter-base': [
          `@willbooster/tree-sitter-base@${copiedGrammar}`,
          '',
          {},
          `sha512-tsb-${copiedGrammar}`,
        ],
        'cross-spawn': [`cross-spawn@${crossSpawn}`, '', {}, `sha512-cs-${crossSpawn}`],
        oxlint: [`oxlint@${oxlint}`, '', { dependencies: { 'cross-spawn': `^${crossSpawn}` } }, `sha512-ox-${oxlint}`],
        runtime: [`runtime@${runtime}`, '', {}, `sha512-rt-${runtime}`],
      },
    }),
    'package.json': JSON.stringify({
      name: 'example-grammar',
      scripts: { 'build-wasm': 'script/generate --build-wasm' },
      devDependencies: { '@willbooster/tree-sitter-base': copiedGrammar, oxlint, runtime },
      peerDependencies: { runtime: '>=1.0.0' },
      overrides: { 'cross-spawn': crossSpawn },
    }),
  };
}

export function monorepoFiles({ minimist = '1.2.7', oxlint = '1.0.0', patchTag = 'v1' } = {}) {
  const devDependencies = { '@anolilab/multi-semantic-release': '4.6.9', oxlint };
  const patchedDependencies = { 'semver@7.8.0': 'patches/semver@7.8.0.patch' };
  return {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'bun.lock': makeBunLock({
      patchedDependencies,
      workspaces: {
        '': { name: 'monorepo-root', devDependencies },
        'packages/cfg': { name: '@scope/cfg' },
        'packages/cli': { name: '@scope/cli', dependencies: { '@scope/core': 'workspace:*', semver: '^7.8.0' } },
        'packages/core': { name: '@scope/core' },
        'packages/util': { name: '@scope/util', dependencies: { minimist: '^1.2.0' } },
      },
      packages: {
        '@anolilab/multi-semantic-release': ['@anolilab/multi-semantic-release@4.6.9', '', {}, 'sha512-msr1'],
        '@scope/core': ['@scope/core@workspace:packages/core'],
        minimist: [`minimist@${minimist}`, '', {}, `sha512-mm-${minimist}`],
        oxlint: [`oxlint@${oxlint}`, '', {}, `sha512-ox-${oxlint}`],
        semver: ['semver@7.8.0', '', {}, 'sha512-sv-7.8.0'],
      },
    }),
    'package.json': JSON.stringify({
      name: 'monorepo-root',
      private: true,
      'multi-release': { rootFiles: { files: ['shared.json'], packages: ['@scope/cfg'], release: 'major' } },
      patchedDependencies,
      workspaces: ['packages/*'],
      devDependencies,
    }),
    'packages/cfg/package.json': JSON.stringify({ name: '@scope/cfg', scripts: {} }),
    'packages/cli/package.json': JSON.stringify({
      name: '@scope/cli',
      scripts: { build: 'build-ts app' },
      dependencies: { '@scope/core': 'workspace:*', semver: '^7.8.0' },
    }),
    'packages/core/package.json': JSON.stringify({ name: '@scope/core', private: true }),
    'packages/util/package.json': JSON.stringify({ name: '@scope/util', dependencies: { minimist: '^1.2.0' } }),
    'patches/semver@7.8.0.patch': `--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-v0\n+${patchTag}\n`,
  };
}

export function releasercJson(publishPlugin, extra = {}) {
  return JSON.stringify({ ...extra, plugins: [['@semantic-release/commit-analyzer', analyzerOptions], publishPlugin] });
}

export function makeBunLock({ packages, patchedDependencies, workspaces }) {
  return `${JSON.stringify({ lockfileVersion: 1, ...(patchedDependencies ? { patchedDependencies } : {}), workspaces, packages }, undefined, 2)}\n`;
}
