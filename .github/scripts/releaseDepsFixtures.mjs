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

export function runtimeLibFiles({ hoisted = true, inManifestRelease = false, oxlint, qs }) {
  const pkg = {
    name: 'runtime-lib',
    scripts: { build: 'build-ts lib' },
    dependencies: { 'http-client': '1.0.0' },
    devDependencies: { oxlint },
    ...(inManifestRelease && { release: JSON.parse(releasercJson('@willbooster/wb')) }),
  };
  const packages = hoisted
    ? {
        'http-client': ['http-client@1.0.0', '', { dependencies: { qs: '^6.16.0' } }, 'sha512-hc1'],
        oxlint: [`oxlint@${oxlint}`, '', {}, `sha512-ox-${oxlint}`],
        qs: [`qs@${qs}`, '', {}, `sha512-qs-${qs}`],
      }
    : {
        'http-client': ['http-client@1.0.0', '', { dependencies: { qs: '^6.16.0' } }, 'sha512-hc1'],
        'http-client/qs': [`qs@${qs}`, '', {}, `sha512-qs-${qs}`],
        oxlint: [`oxlint@${oxlint}`, '', { dependencies: { qs: '^5.0.0' } }, `sha512-ox-${oxlint}`],
        qs: ['qs@5.0.0', '', {}, 'sha512-qs-5'],
      };
  return {
    'bun.lock': makeBunLock({
      workspaces: {
        '': { name: 'runtime-lib', dependencies: { 'http-client': '1.0.0' }, devDependencies: { oxlint } },
      },
      packages,
    }),
    'package.json': JSON.stringify(pkg),
  };
}

export function yarnLibFiles({ berry = false, bom = false, oxlint, qs }) {
  const prefix = bom ? '\uFEFF' : '';
  return {
    'package.json': `${prefix}${JSON.stringify({
      name: 'yarn-runtime-lib',
      scripts: { build: 'echo built-yarn', release: 'echo released-yarn' },
      dependencies: { 'http-client': '1.0.0' },
      devDependencies: { oxlint },
    })}`,
    'yarn.lock': berry
      ? `__metadata:\n  version: 8\n\n"http-client@npm:1.0.0":\n  version: 1.0.0\n  resolution: "http-client@npm:1.0.0"\n  dependencies:\n    qs: "npm:^6.16.0"\n  checksum: hc1\n\n"oxlint@npm:${oxlint}":\n  version: ${oxlint}\n  resolution: "oxlint@npm:${oxlint}"\n  checksum: ox-${oxlint}\n\n"qs@npm:^6.16.0":\n  version: ${qs}\n  resolution: "qs@npm:${qs}"\n  checksum: qs-${qs}\n`
      : `# yarn lockfile v1\n\nhttp-client@1.0.0:\n  version "1.0.0"\n  integrity sha512-hc1\n  dependencies:\n    qs "^6.16.0"\n\noxlint@${oxlint}:\n  version "${oxlint}"\n  integrity sha512-ox-${oxlint}\n\nqs@^6.16.0:\n  version "${qs}"\n  integrity sha512-qs-${qs}\n`,
  };
}

export function monorepoFiles({ coreHasSemver = false, minimist = '1.2.7', oxlint, patchTag, semver }) {
  const devDependencies = { '@anolilab/multi-semantic-release': '4.6.9', oxlint, semver };
  const patchedDependencies = { 'semver@7.8.0': 'patches/semver@7.8.0.patch' };
  const coreDeps = coreHasSemver ? { dependencies: { semver: `^${semver}` } } : {};
  return {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'bun.lock': makeBunLock({
      patchedDependencies,
      workspaces: {
        '': { name: 'monorepo-root', devDependencies },
        'packages/cfg': { name: '@scope/cfg' },
        'packages/cli': { name: '@scope/cli', dependencies: { '@scope/core': 'workspace:*', semver: '^7.8.0' } },
        'packages/core': { name: '@scope/core', ...coreDeps },
        'packages/util': { name: '@scope/util', dependencies: { minimist: '^1.2.0' } },
      },
      packages: {
        '@anolilab/multi-semantic-release': ['@anolilab/multi-semantic-release@4.6.9', '', {}, 'sha512-msr1'],
        '@scope/core': ['@scope/core@workspace:packages/core'],
        minimist: [`minimist@${minimist}`, '', {}, `sha512-mm-${minimist}`],
        oxlint: [`oxlint@${oxlint}`, '', {}, `sha512-ox-${oxlint}`],
        semver: [`semver@${semver}`, '', {}, `sha512-sv-${semver}`],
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
    'packages/core/package.json': JSON.stringify({ name: '@scope/core', private: true, ...coreDeps }),
    'packages/util/package.json': JSON.stringify({ name: '@scope/util', dependencies: { minimist: '^1.2.0' } }),
    'patches/semver@7.8.0.patch': `--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-v0\n+${patchTag}\n`,
  };
}

export function releasercJson(publishPlugin) {
  return JSON.stringify({ plugins: [['@semantic-release/commit-analyzer', analyzerOptions], publishPlugin] });
}

export function makeBunLock({ packages, patchedDependencies, workspaces }) {
  return `${JSON.stringify({ lockfileVersion: 1, ...(patchedDependencies ? { patchedDependencies } : {}), workspaces, packages }, undefined, 2)}\n`;
}
