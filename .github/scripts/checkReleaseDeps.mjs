import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const rulesStep = workflow.jobs.release.steps.find((step) => step.id === 'release-rules');
assert.ok(rulesStep, 'Expected release-rules step in release.yml');

const isolatedEnv = {
  ...process.env,
  GIT_AUTHOR_EMAIL: 'check@example.com',
  GIT_AUTHOR_NAME: 'check',
  GIT_COMMITTER_EMAIL: 'check@example.com',
  GIT_COMMITTER_NAME: 'check',
  GIT_CONFIG_COUNT: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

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

assert.equal(evaluatesStepIf({ ref: 'refs/heads/release' }), true);
assert.equal(evaluatesStepIf({ eventName: 'workflow_dispatch', actor: 'maintainer' }), true);
assert.equal(
  evaluatesStepIf({ eventName: 'workflow_dispatch', actor: 'github-actions[bot]', ref: 'refs/heads/topic' }),
  false
);
assert.equal(evaluatesStepIf({ eventName: 'push', ref: 'refs/heads/main', defaultBranch: 'main' }), true);
assert.equal(evaluatesStepIf({ eventName: 'push', ref: 'refs/heads/feature', defaultBranch: 'main' }), false);
assert.equal(evaluatesStepIf({ stale: 'true', ref: 'refs/heads/release' }), false);

// 1. Force-all mode on `release` branch or manual dispatch forces every unreleased commit.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'package.json': JSON.stringify({ name: 'grammar-pkg', devDependencies: { oxlint: '1.0.0' } }),
  });
  tag('v1.0.0');
  await commitFiles('chore: docs tweak', { 'README.md': 'hello\n' });
  runRulesStep({ forceAll: true });
  const updated = await readJson(cwd, '.releaserc.json');
  assert.equal(updated.plugins.length, 3);
  assert.deepEqual(updated.plugins[0][1].releaseRules, [
    { breaking: true, release: 'major' },
    { type: 'feat', release: 'minor' },
    { release: 'patch' },
  ]);
});

// 2. Grammar / zero-runtime-dep repository skips dev-only chore(deps) updates, while releasing Cargo [dependencies] updates.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial grammar', {
    '.releaserc.json': releasercJson(['@willbooster/wb/release-plugin', { crate: 'example-grammar', pkgRoot: '.' }]),
    ...grammarFiles({
      cc: '1.1.0',
      crossSpawn: '7.1.0',
      lang: '0.1',
      oxlint: '1.0.0',
      runtime: '1.0.0',
      testHelper: '1.0',
    }),
  });
  tag('v1.0.0');

  await commitFiles(
    'chore(deps): update dev tools and overrides [security]',
    grammarFiles({
      cc: '1.2.0',
      crossSpawn: '7.1.1',
      lang: '0.1',
      oxlint: '1.1.0',
      runtime: '1.1.0',
      testHelper: '2.0',
    })
  );
  runRulesStep();
  assert.equal(
    (await readJson(cwd, '.releaserc.json')).plugins.length,
    2,
    'Dev-only updates in grammar repositories must not force a patch release'
  );

  await commitFiles(
    'chore(deps): bump crate runtime dependency',
    grammarFiles({
      cc: '1.2.0',
      crossSpawn: '7.1.1',
      lang: '0.2',
      oxlint: '1.1.0',
      runtime: '1.1.0',
      testHelper: '2.0',
    })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

// 3. Unbundled package with runtime dependencies skips dev-only updates but releases transitive runtime lockfile updates.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial lib', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    ...runtimeLibFiles({ oxlint: '1.0.0', qs: '6.16.1' }),
  });
  tag('v1.2.0');

  await commitFiles(
    'chore(deps): update dependency oxlint to v1.1.0',
    runtimeLibFiles({ oxlint: '1.1.0', qs: '6.16.1' })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('chore(deps): lock file maintenance', runtimeLibFiles({ oxlint: '1.1.0', qs: '6.17.1' }));
  await commitFiles('docs: note maintenance', { 'README.md': 'updated\n' });
  runRulesStep();
  const updated = await readJson(cwd, '.releaserc.json');
  assert.equal(updated.plugins.length, 3);
  assert.deepEqual(updated.plugins[0][1].releaseRules, [
    { breaking: true, release: 'major' },
    { type: 'chore', scope: 'deps', release: 'patch' },
    { type: 'chore', scope: 'deps-*', release: 'patch' },
    { type: 'build', scope: 'deps', release: 'patch' },
    { type: 'build', scope: 'deps-*', release: 'patch' },
  ]);
});

// 4. Bundled CLI (build-ts app) and deployed service both release on chore(deps)/build(deps) updates.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const bundledFiles = (ver) => ({
    'bun.lock': makeBunLock({
      workspaces: { '': { name: 'bundled-cli', devDependencies: { '@yarnpkg/core': ver } } },
      packages: { '@yarnpkg/core': [`@yarnpkg/core@${ver}`, '', {}, `sha512-${ver}`] },
    }),
    'package.json': JSON.stringify({
      name: 'bundled-cli',
      scripts: { build: 'build-ts app' },
      devDependencies: { '@yarnpkg/core': ver },
    }),
  });
  await commitFiles('feat: initial bundled cli', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    ...bundledFiles('4.0.0'),
  });
  tag('v2.0.0');
  await commitFiles('chore(deps): update dependency @yarnpkg/core to v4.0.1', bundledFiles('4.0.1'));
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial service', {
    '.releaserc.json': releasercJson('@semantic-release/github'),
    'package.json': JSON.stringify({ name: 'web-service', private: true }),
  });
  tag('v1.0.0');
  await commitFiles('build(deps): update base container digest', { Dockerfile: 'FROM oven/bun:1.3.15\n' });
  runRulesStep({ triggerDeployWorkflow: 'deploy-production.yml' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

// 5. multi-semantic-release monorepo: releases only workspaces whose shipped/bundled deps changed, and none for root-only dev updates.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial monorepo', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'packages/cfg/package.json': JSON.stringify({ name: '@scope/cfg', scripts: {} }),
    'packages/cli/package.json': JSON.stringify({
      name: '@scope/cli',
      scripts: { build: 'build-ts app' },
      dependencies: { semver: '7.8.0' },
    }),
    ...monorepoFiles({ oxlint: '1.0.0', semver: '7.8.0' }),
  });
  tag('@scope/cfg@1.0.0');
  tag('@scope/cli@1.0.0');

  await commitFiles(
    'chore(deps): update dependency oxlint to v1.1.0',
    monorepoFiles({ oxlint: '1.1.0', semver: '7.8.0' })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, 'package.json'))['multi-release'], undefined);

  await commitFiles('chore(deps): lock file maintenance', monorepoFiles({ oxlint: '1.1.0', semver: '7.8.1' }));
  runRulesStep();
  assert.deepEqual((await readJson(cwd, 'package.json'))['multi-release'], {
    rootFiles: {
      files: ['bun.lock', 'packages/cli/package.json'],
      packages: ['@scope/cli'],
    },
  });
});

console.log('Checked default-branch and forced dependency patch release rules.');

function releasercJson(publishPlugin) {
  return JSON.stringify({ plugins: [['@semantic-release/commit-analyzer', analyzerOptions], publishPlugin] });
}

async function readJson(cwd, relativePath) {
  return JSON.parse(await fs.readFile(path.join(cwd, relativePath), 'utf8'));
}

function grammarFiles({ cc, crossSpawn, lang, oxlint, runtime, testHelper }) {
  return {
    'Cargo.lock': `[[package]]\nname = "cc"\nversion = "${cc}"\n`,
    'Cargo.toml': `[package]\nname = "example-grammar"\nversion = "0.0.0"\n[dependencies]\ntree-sitter-language = "${lang}"\n[dev-dependencies]\ntest-helper = "${testHelper}"\n`,
    'bun.lock': makeBunLock({
      workspaces: {
        '': { name: 'example-grammar', devDependencies: { oxlint }, peerDependencies: { runtime: '>=1.0.0' } },
      },
      packages: {
        'cross-spawn': [`cross-spawn@${crossSpawn}`, '', {}, `sha512-cs-${crossSpawn}`],
        oxlint: [`oxlint@${oxlint}`, '', { dependencies: { 'cross-spawn': `^${crossSpawn}` } }, `sha512-ox-${oxlint}`],
        runtime: [`runtime@${runtime}`, '', {}, `sha512-rt-${runtime}`],
      },
    }),
    'package.json': JSON.stringify({
      name: 'example-grammar',
      devDependencies: { oxlint, runtime },
      peerDependencies: { runtime: '>=1.0.0' },
      overrides: { 'cross-spawn': crossSpawn },
    }),
  };
}

function runtimeLibFiles({ oxlint, qs }) {
  return {
    'bun.lock': makeBunLock({
      workspaces: {
        '': { name: 'runtime-lib', dependencies: { 'http-client': '1.0.0' }, devDependencies: { oxlint } },
      },
      packages: {
        'http-client': ['http-client@1.0.0', '', { dependencies: { qs: '^6.16.0' } }, 'sha512-hc1'],
        oxlint: [`oxlint@${oxlint}`, '', {}, `sha512-ox-${oxlint}`],
        qs: [`qs@${qs}`, '', {}, `sha512-qs-${qs}`],
      },
    }),
    'package.json': JSON.stringify({
      name: 'runtime-lib',
      scripts: { build: 'build-ts lib' },
      dependencies: { 'http-client': '1.0.0' },
      devDependencies: { oxlint },
    }),
  };
}

function monorepoFiles({ oxlint, semver }) {
  const devDependencies = { '@anolilab/multi-semantic-release': '4.6.9', oxlint };
  return {
    'bun.lock': makeBunLock({
      workspaces: {
        '': { name: 'monorepo-root', devDependencies },
        'packages/cfg': { name: '@scope/cfg' },
        'packages/cli': { name: '@scope/cli', dependencies: { semver: '7.8.0' } },
      },
      packages: {
        '@anolilab/multi-semantic-release': ['@anolilab/multi-semantic-release@4.6.9', '', {}, 'sha512-msr1'],
        oxlint: [`oxlint@${oxlint}`, '', {}, `sha512-ox-${oxlint}`],
        semver: [`semver@${semver}`, '', {}, `sha512-sv-${semver}`],
      },
    }),
    'package.json': JSON.stringify({
      name: 'monorepo-root',
      private: true,
      workspaces: ['packages/*'],
      devDependencies,
    }),
  };
}

function evaluatesStepIf({
  actor = 'renovate[bot]',
  defaultBranch = 'main',
  eventName = 'push',
  ref = 'refs/heads/main',
  stale = '',
}) {
  const context = JSON.parse(
    JSON.stringify({
      github: {
        actor,
        event: { repository: { default_branch: defaultBranch } },
        event_name: eventName,
        ref,
      },
      steps: { 'stale-check': { outputs: { stale } } },
    }),
    data.reviver
  );
  const { tokens } = new Lexer(rulesStep.if.slice(3, -2)).lex();
  const expression = new Parser(tokens, ['github', 'steps'], []).parse();
  return Boolean(JSON.parse(JSON.stringify(new Evaluator(expression, context).evaluate(), data.replacer)));
}

function makeBunLock({ packages, workspaces }) {
  return `${JSON.stringify({ lockfileVersion: 1, workspaces, packages }, undefined, 2)}\n`;
}

async function withRepo(fn) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-deps-'));
  try {
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git('init', '--quiet', '--initial-branch=main');
    const commitFiles = async (message, files) => {
      for (const [relativePath, content] of Object.entries(files)) {
        const fullPath = path.join(cwd, relativePath);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content);
      }
      git('add', '--all');
      git('commit', '--quiet', '--allow-empty', '--message', message);
    };
    const tag = (name) => git('tag', name);
    const script = rulesStep.run.replace("${{ steps.env-info.outputs.runner == 'bun' && 'bun' || 'node' }}", 'bun');
    const runRulesStep = ({ forceAll = false, triggerDeployWorkflow = '' } = {}) => {
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
        cwd,
        encoding: 'utf8',
        env: {
          ...isolatedEnv,
          FORCE_ALL: String(forceAll),
          TRIGGER_DEPLOY_WORKFLOW: triggerDeployWorkflow,
        },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    await fn({ commitFiles, cwd, runRulesStep, tag });
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
