import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

import {
  grammarFiles,
  makeBunLock,
  monorepoFiles,
  releasercJson,
  runtimeLibFiles,
  yarnLibFiles,
} from './releaseDepsFixtures.mjs';

const require = createRequire(import.meta.url);
const actionDir = path.resolve('.github/actions/configure-release-rules');
const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const action = Bun.YAML.parse(await fs.readFile(path.join(actionDir, 'action.yml'), 'utf8'));
const buildStep = workflow.jobs.release.steps.find((step) => step.name === 'Build');
const rulesStep = workflow.jobs.release.steps.find((step) => step.id === 'release-rules');
const releaseStep = workflow.jobs.release.steps.find((step) => step.id === 'release');
const actionStep = action.runs.steps[0];
assert.ok(buildStep && rulesStep && releaseStep && actionStep, 'Expected Build, release-rules, Release, and action');
assert.equal(rulesStep.uses, 'WillBooster/reusable-workflows/.github/actions/configure-release-rules@main');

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

assert.equal(evaluatesStepIf({ ref: 'refs/heads/release' }), true);
assert.equal(evaluatesStepIf({ eventName: 'workflow_dispatch', actor: 'maintainer' }), true);
assert.equal(
  evaluatesStepIf({
    eventName: 'workflow_dispatch',
    actor: 'github-actions[bot]',
    ref: 'refs/heads/release-pending/1',
  }),
  false
);
assert.equal(
  evaluatesStepIf({
    eventName: 'workflow_dispatch',
    actor: 'github-actions[bot]',
    ref: 'refs/heads/main',
    defaultBranch: 'main',
  }),
  true
);
assert.equal(evaluatesStepIf({ eventName: 'push', ref: 'refs/heads/main', defaultBranch: 'main' }), true);
assert.equal(evaluatesStepIf({ eventName: 'push', ref: 'refs/heads/feature', defaultBranch: 'main' }), false);
assert.equal(evaluatesStepIf({ stale: 'true', ref: 'refs/heads/release' }), false);

// 1. Force-all mode on `release` push or human `workflow_dispatch` preserves both `multi-release.rootFiles` and `release.plugins`.
for (const ctx of [
  { eventName: 'push', ref: 'refs/heads/release' },
  { actor: 'maintainer', eventName: 'workflow_dispatch', ref: 'refs/heads/main' },
]) {
  await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
    await commitFiles('feat: initial', {
      'bun.lock': makeBunLock({
        workspaces: { '': { name: 'mono', devDependencies: { '@anolilab/multi-semantic-release': '4.6.9' } } },
        packages: {
          '@anolilab/multi-semantic-release': ['@anolilab/multi-semantic-release@4.6.9', '', {}, 'sha512-m'],
        },
      }),
      'package.json': JSON.stringify({
        name: 'mono',
        private: true,
        devDependencies: { '@anolilab/multi-semantic-release': '4.6.9' },
        'multi-release': { rootFiles: { files: ['shared.json'], packages: ['@scope/lib'] } },
        release: JSON.parse(releasercJson('@willbooster/wb')),
      }),
    });
    tag('v1.0.0');
    await commitFiles('chore: docs tweak', { 'README.md': 'hello\n' });
    runRulesStep(ctx);
    const updated = await readJson(cwd, 'package.json');
    assert.deepEqual(updated['multi-release'].rootFiles, {
      files: ['shared.json', 'bun.lock'],
      packages: ['@scope/lib'],
    });
    assert.equal(updated.release.plugins.length, 3);
    assert.deepEqual(updated.release.plugins[0][1].releaseRules, [
      { breaking: true, release: 'major' },
      { type: 'feat', release: 'minor' },
      { release: 'patch' },
    ]);
  });
}

// 2. Grammar repository skips dev-only updates while releasing copied grammar devDependencies and inherited workspace crates.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial grammar', {
    '.releaserc.json': releasercJson(['@willbooster/wb/release-plugin', { crate: 'example-grammar', pkgRoot: '.' }]),
    ...grammarFiles({
      cc: '1.1.0',
      copiedGrammar: '41.0.1',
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
      copiedGrammar: '41.0.1',
      crossSpawn: '7.1.1',
      lang: '0.1',
      oxlint: '1.1.0',
      runtime: '1.1.0',
      testHelper: '2.0',
    })
  );
  runRulesStep({ actor: 'github-actions[bot]', eventName: 'workflow_dispatch' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles(
    'chore(deps): update dependency @willbooster/tree-sitter-base to v41.0.2',
    grammarFiles({
      cc: '1.2.0',
      copiedGrammar: '41.0.2',
      crossSpawn: '7.1.1',
      lang: '0.1',
      oxlint: '1.1.0',
      runtime: '1.1.0',
      testHelper: '2.0',
    })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const wsCrateFiles = (langVer) => ({
    '.gitignore': '.tmp/\n',
    '.releaserc.json': releasercJson([
      '@willbooster/wb/release-plugin',
      { crate: 'nested-crate', pkgRoot: '.tmp/pkg' },
    ]),
    'Cargo.toml': `[workspace]\nmembers = ["lib"]\n[workspace.dependencies]\ntree-sitter-language = "${langVer}"\n`,
    'lib/Cargo.toml':
      '[package]\nname = "nested-crate"\nversion = "0.0.0"\n[dependencies]\ntree-sitter-language.workspace = true\n',
    'package.json': JSON.stringify({ name: 'ws-grammar', devDependencies: { oxlint: '1.0.0' } }),
  });
  await commitFiles('feat: initial workspace crate', wsCrateFiles('0.1.0'));
  tag('v1.0.0');
  await commitFiles('chore(deps): bump oxlint with untracked pkgRoot', {
    'package.json': JSON.stringify({ name: 'ws-grammar', devDependencies: { oxlint: '1.1.0' } }),
  });
  await fs.mkdir(path.join(cwd, '.tmp/pkg'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.tmp/pkg/package.json'), JSON.stringify({ name: 'ws-grammar' }));
  runRulesStep({ runner: 'node' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('chore(deps): bump workspace crate dependency', wsCrateFiles('0.2.0'));
  runRulesStep({ runner: 'node' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

// 3. Unbundled package skips dev-only updates & hoisting shifts, supports prerelease tags & UTF-8 BOM manifests,
//    and scopes Cargo lockfile checks to shipped crates rather than unpublished CLI tools or test fixtures.
for (const mode of ['bun', 'yarn-v1', 'yarn-berry']) {
  const isBun = mode === 'bun';
  const build = (oxlint, qs, hoisted = true) =>
    isBun
      ? runtimeLibFiles({ hoisted, inManifestRelease: true, oxlint, qs })
      : {
          '.releaserc.json': releasercJson('@semantic-release/npm'),
          ...yarnLibFiles({ berry: mode === 'yarn-berry', bom: mode === 'yarn-v1', oxlint, qs }),
        };
  const pluginCount = async (cwd) =>
    isBun
      ? (await readJson(cwd, 'package.json')).release.plugins.length
      : (await readJson(cwd, '.releaserc.json')).plugins.length;
  const runner = isBun ? 'bun' : 'node';
  await withRepo(async ({ commitFiles, cwd, runBuildStep, runReleaseStep, runRulesStep, tag }) => {
    await commitFiles('feat: older baseline', build('0.9.0', '6.15.0', false));
    tag('v1.1.0');
    await commitFiles('feat: prerelease baseline', build('1.0.0', '6.16.1', false));
    tag('v1.2.0-beta.1');
    await commitFiles('chore(deps): update dependency oxlint and hoist qs', build('1.1.0', '6.16.1', true));
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 2);
    await commitFiles('chore(deps): lock file maintenance', build('1.1.0', '6.17.1', true));
    if (isBun) await commitFiles('docs: note maintenance', { 'README.md': 'updated\n' });
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 3);
    if (isBun) assert.equal(await runReleaseStep(), 'ran-fallback-semantic-release\n');
    if (mode === 'yarn-v1') {
      assert.match(runBuildStep('npm'), /built-yarn/u);
      assert.match(await runReleaseStep('npm'), /released-yarn/u);
      await fs.writeFile(path.join(cwd, 'package.json'), '\uFEFF{bad json');
      assert.equal(runBuildStep('npm', false).status, 2);
    }
  });
}

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const prebuiltCargo = ({ cliDep, fixtureDep, serdeVer, tempfileVer }) => ({
    '.releaserc.json': releasercJson(['@willbooster/wb/release-plugin', { crate: 'core-lib', pkgRoot: '.' }]),
    'Cargo.lock': `version = 4\n[[package]]\nname = "clap_complete"\nversion = "${cliDep}"\n`,
    'Cargo.toml': `[workspace]\nmembers = ["lib", "crates/cli"]\n[workspace.dependencies]\nclap_complete = "${cliDep}"\n`,
    'crates/cli/Cargo.toml':
      '[package]\nname = "cli"\nversion = "0.0.0"\npublish = false\n[dependencies]\nclap_complete.workspace = true\n',
    'lib/Cargo.toml': '[package]\nname = "core-lib"\nversion = "0.0.0"\n',
    'native/Cargo.lock': `version = 4\n[[package]]\nname = "serde"\nversion = "${serdeVer}"\n[[package]]\nname = "tempfile"\nversion = "${tempfileVer}"\n`,
    'native/Cargo.toml':
      '[package]\nname = "native-wasm"\nversion = "0.0.0"\npublish = false\n[lib]\ncrate-type = ["cdylib"]\n[dependencies]\nserde = "1.0"\n[dev-dependencies]\ntempfile = "3.0"\n',
    'package.json': JSON.stringify({
      name: 'prebuilt-wasm',
      files: ['dist/', 'native/Cargo.lock', 'native/Cargo.toml', 'native/pkg.wasm'],
      scripts: { build: 'node script/build.ts', 'build-wasm': 'cargo build --manifest-path native/Cargo.toml' },
    }),
    'script/build.ts': "console.log('cargo xtask build-wasm');\n",
    'test/fixtures/app/Cargo.lock': `version = 4\n[[package]]\nname = "x"\nversion = "${fixtureDep}"\n`,
  });
  await commitFiles(
    'feat: initial prebuilt rust',
    prebuiltCargo({ cliDep: '4.1.0', fixtureDep: '1.0.0', serdeVer: '1.0.0', tempfileVer: '3.1.0' })
  );
  tag('v1.0.0');
  await commitFiles(
    'chore(deps): bump unpublished cli, fixture lock, and native dev-dep',
    prebuiltCargo({ cliDep: '4.2.0', fixtureDep: '1.1.0', serdeVer: '1.0.0', tempfileVer: '3.2.0' })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles(
    'chore(deps): bump shipped native serde lock',
    prebuiltCargo({ cliDep: '4.2.0', fixtureDep: '1.1.0', serdeVer: '1.0.1', tempfileVer: '3.2.0' })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

// 4. Bundled CLI follows relative imports outside `src/`, tests workflow input mapping for `trigger_deploy_workflow`,
//    and preserves `.releaserc.yml` / `extends` / JS release configs without adding `@semantic-release/npm`.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const bundledFiles = (coreVer, oxlintVer) => ({
    'bun.lock': makeBunLock({
      workspaces: { '': { name: 'bundled-cli', devDependencies: { '@yarnpkg/core': coreVer, oxlint: oxlintVer } } },
      packages: {
        '@yarnpkg/core': [`@yarnpkg/core@${coreVer}`, '', {}, `sha512-${coreVer}`],
        oxlint: [`oxlint@${oxlintVer}`, '', {}, `sha512-ox-${oxlintVer}`],
      },
    }),
    'package.json': JSON.stringify({
      name: 'bundled-cli',
      scripts: { build: 'build-ts app' },
      devDependencies: { '@yarnpkg/core': coreVer, oxlint: oxlintVer },
    }),
    'runtime.ts': "import { Configuration } from '@yarnpkg/core';\nexport { Configuration };\n",
    'src/index.ts': "import { Configuration } from '../runtime';\nconsole.log(Configuration);\n",
  });
  await commitFiles('feat: initial bundled cli', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    ...bundledFiles('4.0.0', '1.0.0'),
  });
  tag('v2.0.0');
  await commitFiles('chore(deps): update oxlint to v1.1.0', bundledFiles('4.0.0', '1.1.0'));
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('chore(deps): update @yarnpkg/core to v4.0.1', bundledFiles('4.0.1', '1.1.0'));
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial publishing service with deploy trigger', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'package.json': JSON.stringify({ name: 'deployed-pkg' }),
  });
  tag('v1.0.0');
  await commitFiles('build(deps): update base container digest', { Dockerfile: 'FROM oven/bun:1.5.0\n' });
  runRulesStep({ triggerDeployWorkflow: '' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);
  runRulesStep({ triggerDeployWorkflow: 'deploy-production.yml' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: github-only service with .releaserc.yml', {
    '.releaserc.yml':
      'branches: [main]\nplugins:\n  - ["@semantic-release/commit-analyzer", {"parserOpts": {"noteKeywords": ["BREAKING"]}}]\n  - "@semantic-release/github"\n',
    'package.json': JSON.stringify({ name: 'web-service', private: true }),
  });
  tag('v1.0.0');
  await commitFiles('build(deps): update base container digest', { Dockerfile: 'FROM oven/bun:1.5.0\n' });
  runRulesStep();
  await assert.rejects(fs.access(path.join(cwd, '.releaserc.json')));
  const updated = Bun.YAML.parse(await fs.readFile(path.join(cwd, '.releaserc.yml'), 'utf8'));
  assert.deepEqual(updated.branches, ['main']);
  assert.equal(updated.plugins.length, 3);
  assert.equal(updated.plugins.includes('@semantic-release/npm'), false);
  assert.deepEqual(updated.plugins[0][1].parserOpts.noteKeywords, ['BREAKING']);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: github-only service with extends', {
    '.releaserc.json': JSON.stringify({ extends: './shared-release.json' }),
    'package.json': JSON.stringify({ name: 'extended-service', private: true }),
    'shared-release.json': JSON.stringify({
      branches: ['main'],
      plugins: ['@semantic-release/commit-analyzer', '@semantic-release/github'],
    }),
  });
  tag('v1.0.0');
  await commitFiles('chore(deps): update service pin', { Dockerfile: 'FROM oven/bun:1.5.1\n' });
  runRulesStep();
  const updated = await readJson(cwd, '.releaserc.json');
  assert.equal(updated.extends, './shared-release.json');
  assert.equal(updated.plugins.length, 3);
  assert.equal(updated.plugins.includes('@semantic-release/npm'), false);
});

// 5. multi-semantic-release monorepo preserves caller `multi-release.rootFiles`, attaches workspace-scoped plugin,
//    and tracks added/removed dependencies across local `workspace:*` edges in Bun and Yarn Berry.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial monorepo', {
    'shared.json': '{"v":1}\n',
    ...monorepoFiles({ coreHasSemver: false, oxlint: '1.0.0', patchTag: 'v1', semver: '7.8.0' }),
  });
  for (const pkgName of ['cfg', 'cli', 'util']) tag(`@scope/${pkgName}@1.0.0`);

  await commitFiles(
    'chore(deps): update dependency oxlint to v1.1.0',
    monorepoFiles({ coreHasSemver: false, oxlint: '1.1.0', patchTag: 'v1', semver: '7.8.0' })
  );
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('docs: bump shared.json for cfg', { 'shared.json': '{"v":2}\n' });
  await commitFiles(
    'chore(deps): update local semver patch',
    monorepoFiles({ coreHasSemver: false, oxlint: '1.1.0', patchTag: 'v2', semver: '7.8.0' })
  );
  runRulesStep();
  assert.deepEqual((await readJson(cwd, 'package.json'))['multi-release'], {
    rootFiles: { files: ['shared.json'], packages: ['@scope/cfg'], release: 'major' },
  });
  const patchAnalyze = await loadWorkspacePlugin(cwd);
  assert.deepEqual(
    ['cfg', 'util', 'cli'].map((n) => patchAnalyze(`packages/${n}`).release),
    [null, null, 'patch']
  );
  assert.match(patchAnalyze('packages/cli').notes, /patches\/semver@7\.8\.0\.patch/u);
  tag('@scope/cli@1.0.1');

  await commitFiles(
    'chore(deps): promote hoisted semver into workspace dependency',
    monorepoFiles({ coreHasSemver: true, oxlint: '1.1.0', patchTag: 'v2', semver: '7.8.0' })
  );
  runRulesStep();
  const wsAnalyze = await loadWorkspacePlugin(cwd);
  assert.deepEqual(
    ['cli', 'util'].map((n) => wsAnalyze(`packages/${n}`).release),
    ['patch', null]
  );
  tag('@scope/cli@1.0.2');

  await commitFiles(
    'chore(deps): lock file maintenance',
    monorepoFiles({ coreHasSemver: true, minimist: '1.2.8', oxlint: '1.1.0', patchTag: 'v2', semver: '7.8.0' })
  );
  runRulesStep();
  const lockAnalyze = await loadWorkspacePlugin(cwd);
  assert.deepEqual(
    ['cli', 'util'].map((n) => lockAnalyze(`packages/${n}`).release),
    [null, 'patch']
  );
  assert.match(lockAnalyze('packages/util').notes, /bun\.lock/u);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const yarnWs = (withOpt) => ({
    '.releaserc.json': releasercJson('@semantic-release/npm'),
    'package.json': JSON.stringify({
      name: 'yarn-mono',
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { '@anolilab/multi-semantic-release': '4.6.9' },
    }),
    'packages/cli/package.json': JSON.stringify({ name: '@scope/cli', dependencies: { '@scope/core': 'workspace:*' } }),
    'packages/core/package.json': JSON.stringify({
      name: '@scope/core',
      private: true,
      ...(withOpt ? { optionalDependencies: { semver: '^7.8.0' } } : {}),
    }),
    'yarn.lock': `__metadata:\n  version: 8\n\n"@scope/core@workspace:packages/core":\n  version: 0.0.0-use.local\n  resolution: "@scope/core@workspace:packages/core"\n${withOpt ? '\n"semver@npm:^7.8.0":\n  version: 7.8.0\n  resolution: "semver@npm:7.8.0"\n  checksum: sv780\n' : ''}`,
  });
  await commitFiles('feat: initial yarn workspace', yarnWs(true));
  tag('@scope/cli@1.0.0');
  await commitFiles('chore(deps): drop optional workspace dependency', yarnWs(false));
  runRulesStep({ runner: 'node' });
  assert.equal((await loadWorkspacePlugin(cwd))('packages/cli').release, 'patch');
});

console.log('Checked default-branch and forced dependency patch release rules.');

async function loadWorkspacePlugin(cwd) {
  const [pluginPath, pluginCfg] = (await readJson(cwd, '.releaserc.json')).plugins[0];
  const plugin = require(pluginPath);
  return (relDir) => {
    const pkgCwd = { cwd: path.join(cwd, relDir) };
    return { notes: plugin.generateNotes(pluginCfg, pkgCwd), release: plugin.analyzeCommits(pluginCfg, pkgCwd) };
  };
}

async function withRepo(fn) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-deps-'));
  const git = (...args) => runChecked(cwd, 'git', args);
  try {
    git('init', '--quiet', '--initial-branch=main');
    const commitFiles = async (message, files) => {
      for (const [rel, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
        await fs.writeFile(path.join(cwd, rel), content);
      }
      git('add', '--all');
      git('commit', '--quiet', '--allow-empty', '--message', message);
    };
    const runRulesStep = ({
      actor = 'renovate[bot]',
      defaultBranch = 'main',
      eventName = 'push',
      ref = 'refs/heads/main',
      runner = 'bun',
      triggerDeployWorkflow = '',
    } = {}) => {
      const ctx = { actor, defaultBranch, eventName, ref, runner, triggerDeployWorkflow };
      assert.equal(evaluatesStepIf(ctx), true, `Expected release-rules step to run for ${JSON.stringify(ctx)}`);
      return runBash(cwd, actionStep.run, { GITHUB_ACTION_PATH: actionDir, RUNNER_TEMP: cwd, ...evaluateStepEnv(ctx) });
    };
    const runBuildStep = (runner = 'bun', checkStatus = true) =>
      runBash(cwd, buildStep.run.replace('${{ steps.env-info.outputs.runner }}', runner), {}, checkStatus);
    const runReleaseStep = async (runner = 'bun') => {
      const fakeBin = path.join(cwd, 'node_modules/semantic-release/bin/semantic-release.js');
      await fs.mkdir(path.dirname(fakeBin), { recursive: true });
      await fs.writeFile(fakeBin, 'console.log("ran-fallback-semantic-release");\n');
      return runBash(cwd, releaseStep.run.replace('${{ steps.env-info.outputs.runner }}', runner));
    };
    await fn({ commitFiles, cwd, runBuildStep, runReleaseStep, runRulesStep, tag: (name) => git('tag', name) });
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}

function evaluatesStepIf(opts) {
  return Boolean(evaluateWorkflowExpr(rulesStep.if, opts));
}

function evaluateStepEnv(ctx) {
  const actionInputs = Object.fromEntries(
    Object.entries(action.inputs ?? {}).map(([name, spec]) => {
      const raw = rulesStep.with?.[name];
      const val = raw === undefined ? (spec?.default ?? '') : evaluateWorkflowExpr(raw, ctx);
      return [name, String(val ?? '')];
    })
  );
  return Object.fromEntries(
    Object.entries(actionStep.env ?? {}).map(([key, raw]) => [
      key,
      raw === undefined ? '' : String(evaluateActionExpr(raw, actionInputs) ?? ''),
    ])
  );
}

function evaluateWorkflowExpr(
  rawExpr,
  {
    actor = 'renovate[bot]',
    defaultBranch = 'main',
    eventName = 'push',
    ref = 'refs/heads/main',
    runner = 'bun',
    stale = '',
    triggerDeployWorkflow = '',
  } = {}
) {
  return evaluateExpr(rawExpr, ['github', 'inputs', 'steps'], {
    github: {
      actor,
      event: { repository: { default_branch: defaultBranch } },
      event_name: eventName,
      ref,
    },
    inputs: { trigger_deploy_workflow: triggerDeployWorkflow },
    steps: {
      'env-info': { outputs: { runner } },
      'stale-check': { outputs: { stale } },
    },
  });
}

function evaluateActionExpr(rawExpr, inputs) {
  return evaluateExpr(rawExpr, ['inputs'], { inputs });
}

function evaluateExpr(rawExpr, allowedContexts, rawContext) {
  assert.equal(typeof rawExpr, 'string', 'Expected workflow expression string');
  const context = JSON.parse(JSON.stringify(rawContext), data.reviver);
  const trimmed = rawExpr.trim();
  const inner = trimmed.startsWith('${{') && trimmed.endsWith('}}') ? trimmed.slice(3, -2).trim() : trimmed;
  const { tokens } = new Lexer(inner).lex();
  const expression = new Parser(tokens, allowedContexts, []).parse();
  return JSON.parse(JSON.stringify(new Evaluator(expression, context).evaluate(), data.replacer));
}

async function readJson(cwd, relativePath) {
  const raw = await fs.readFile(path.join(cwd, relativePath), 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/u, ''));
}

function runBash(cwd, script, extraEnv = {}, checkStatus = true) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...isolatedEnv, ...extraEnv },
  });
  if (result.error) throw result.error;
  if (!checkStatus) return result;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function runChecked(cwd, cmd, args, extraEnv = {}) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...isolatedEnv, ...extraEnv } });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}
