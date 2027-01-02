import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

import { grammarFiles, makeBunLock, monorepoFiles, releasercJson, wsCrateFiles } from './releaseDepsFixtures.mjs';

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
  GITHUB_REF: '',
  GITHUB_REF_NAME: '',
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

// 2. Grammar repository skips dev-only updates while releasing copied grammar devDependencies, inherited workspace crates,
//    and explicit `trigger_deploy_workflow`, and filters prerelease tags by active branch rules.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const grammarRc = releasercJson(['@willbooster/wb/release-plugin', { crate: 'example-grammar', pkgRoot: '.' }], {
    branches: 'main',
  });
  const baseGrammar = {
    cc: '1.1.0',
    copiedGrammar: '41.0.1',
    crossSpawn: '7.1.0',
    lang: '0.1',
    oxlint: '1.0.0',
    runtime: '1.0.0',
    testHelper: '1.0',
  };
  await commitFiles('feat: initial grammar', { '.releaserc.json': grammarRc, ...grammarFiles(baseGrammar) });
  tag('v1.0.0');
  const devUpdated = {
    ...baseGrammar,
    cc: '1.2.0',
    crossSpawn: '7.1.1',
    oxlint: '1.1.0',
    reverseDevs: true,
    runtime: '1.1.0',
    testHelper: '2.0',
  };
  const devUpdatedFiles = grammarFiles(devUpdated);
  await commitFiles('chore(deps): update dev tools and overrides [security]', {
    ...devUpdatedFiles,
    'Cargo.toml': `${devUpdatedFiles['Cargo.toml']}\n[target."cfg(windows)".dev-dependencies]\nwindows-sys = "0.59"\n`,
  });
  runRulesStep({ actor: 'github-actions[bot]', eventName: 'workflow_dispatch' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('build(deps): update container digest', { Dockerfile: 'FROM scratch\n' });
  runRulesStep({ triggerDeployWorkflow: '' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);
  runRulesStep({ triggerDeployWorkflow: 'deploy-production.yml' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);

  await commitFiles('chore(deps): update dependency @willbooster/tree-sitter-base to v41.0.2', {
    '.releaserc.json': grammarRc,
    ...grammarFiles({ ...devUpdated, copiedGrammar: '41.0.2' }),
  });
  tag('v1.1.0-beta.1');
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, git, runRulesStep, tag }) => {
  const remoteDir = await fs.mkdtemp(path.resolve('.tmp/release-notes-remote-'));
  try {
    runChecked(remoteDir, 'git', ['init', '--bare', '--quiet']);
    git('remote', 'add', 'origin', remoteDir);
    await commitFiles('feat: older stable baseline', wsCrateFiles([]));
    tag('v1.0.0');
    await commitFiles('feat: beta prerelease baseline', wsCrateFiles(['ws-a']));
    pushChannelTag(git, 'v1.1.0-beta.1');
    git('update-ref', '-d', 'refs/notes/semantic-release-v1.1.0-beta.1');
    tag('v1.2.0-alpha.1');
    await commitFiles(
      'chore(deps): bump oxlint with untracked pkgRoot',
      wsCrateFiles(['ws-a'], { oxlintVer: '1.1.0' })
    );
    tag('v1.1.5-beta.2');
    await fs.mkdir(path.join(cwd, '.tmp/pkg'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.tmp/pkg/package.json'), JSON.stringify({ name: 'ws-grammar' }));
    runRulesStep({ runner: 'node' });
    assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

    await commitFiles(
      'chore(deps): bump workspace crate dependency features',
      wsCrateFiles(['ws-a', 'ws-b'], { oxlintVer: '1.1.0' })
    );
    runRulesStep({ runner: 'node' });
    assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);

    git('rm', '--quiet', 'tree-sitter.json');
    await commitFiles(
      'feat: runtime crate baseline without tree-sitter.json',
      wsCrateFiles(['ws-a', 'ws-b'], { clapVer: '4.5.1', grammar: false, oxlintVer: '1.1.0' })
    );
    pushChannelTag(git, 'v1.1.6-beta.1');
    await commitFiles(
      'chore(deps): bump cli dependency in non-grammar crate repo',
      wsCrateFiles(['ws-a', 'ws-b'], { clapVer: '4.5.2', grammar: false, oxlintVer: '1.1.0' })
    );
    runRulesStep({ runner: 'node' });
    assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
  } finally {
    await fs.rm(remoteDir, { force: true, recursive: true });
  }
});

// 3. Non-grammar single-release callers release on default-branch `chore(deps*)`/`build(deps*)`, accept UTF-8 BOM manifests,
//    preserve `.releaserc.yml`, and refuse code configs and `extends` configs (except `extends` with local `plugins` on forced runs).
await withRepo(async ({ commitFiles, cwd, runBuildStep, runReleaseStep, runRulesStep, tag }) => {
  await commitFiles('feat: initial bom yarn lib', {
    '.releaserc.yml':
      'branches: [main]\nplugins:\n  - ["@semantic-release/commit-analyzer", {"parserOpts": {"noteKeywords": ["BREAKING"]}}]\n  - "@semantic-release/github"\n',
    'package.json': `\uFEFF${JSON.stringify({
      name: 'yarn-pkg',
      scripts: { build: 'echo built-yarn', release: 'echo released-yarn' },
      devDependencies: { oxlint: '1.0.0' },
    })}`,
  });
  tag('v1.0.0');
  await commitFiles('chore(deps): update oxlint', {
    'package.json': `\uFEFF${JSON.stringify({
      name: 'yarn-pkg',
      scripts: { build: 'echo built-yarn', release: 'echo released-yarn' },
      devDependencies: { oxlint: '1.1.0' },
    })}`,
  });
  runRulesStep({ runner: 'node' });
  await assert.rejects(fs.access(path.join(cwd, '.releaserc.json')));
  const updated = Bun.YAML.parse(await fs.readFile(path.join(cwd, '.releaserc.yml'), 'utf8'));
  assert.deepEqual(updated.branches, ['main']);
  assert.equal(updated.plugins.length, 3);
  assert.equal(updated.plugins.includes('@semantic-release/npm'), false);
  assert.deepEqual(updated.plugins[0][1].parserOpts.noteKeywords, ['BREAKING']);
  assert.match(runBuildStep('npm'), /built-yarn/u);
  assert.match(await runReleaseStep('npm'), /released-yarn/u);
  await fs.writeFile(path.join(cwd, 'package.json'), '\uFEFF{bad json');
  assert.equal(runBuildStep('npm', false).status, 2);
});

await withRepo(async ({ commitFiles, cwd, git, runReleaseStep, runRulesStep, tag }) => {
  await commitFiles('feat: code config and extends refusal on default branch vs forced local plugins', {
    'package.json': JSON.stringify({ name: 'extended-service', private: true }),
    'release.config.cjs':
      'require("node:fs").writeFileSync("ran", "1"); module.exports = { branches: ["main"], tagFormat: "${version}" };\n',
  });
  tag('1.0.0');
  await commitFiles('build(deps): update container digest', { Dockerfile: 'FROM oven/bun:1.5.1\n' });
  const codeOut = runRulesStep({ runner: 'node' });
  assert.match(codeOut, /Cannot safely augment release configuration in release\.config\.cjs/u);
  await assert.rejects(fs.access(path.join(cwd, 'ran')));
  await assert.rejects(fs.access(path.join(cwd, '.releaserc.json')));

  git('rm', '--quiet', 'release.config.cjs');
  await commitFiles('chore: switch to .config/releaserc.json with extends', {
    '.config/releaserc.json': JSON.stringify({ extends: './shared-release.cjs', tagFormat: '${version}' }),
  });
  assert.match(
    runRulesStep({ runner: 'node' }),
    /Cannot safely augment release configuration in \.config\/releaserc\.json/u
  );
  assert.deepEqual(await readJson(cwd, '.config/releaserc.json'), {
    extends: './shared-release.cjs',
    tagFormat: '${version}',
  });

  await commitFiles('chore: add local plugins alongside extends', {
    '.config/releaserc.json': JSON.stringify({
      extends: './shared-release.cjs',
      plugins: ['@semantic-release/commit-analyzer', '@semantic-release/github'],
    }),
  });
  assert.match(
    runRulesStep({ runner: 'node' }),
    /Cannot safely augment release configuration in \.config\/releaserc\.json/u
  );
  assert.equal((await readJson(cwd, '.config/releaserc.json')).plugins.length, 2);

  runRulesStep({ eventName: 'push', ref: 'refs/heads/release', runner: 'node' });
  const forced = await readJson(cwd, '.config/releaserc.json');
  assert.equal(forced.plugins.length, 3);
  assert.equal(await runReleaseStep(), 'ran-fallback-semantic-release\n');
});

// 4. multi-semantic-release monorepo preserves caller `multi-release.rootFiles`, isolates workspace breaking commits
//    from sibling patch releases, and releases non-private workspaces on root lockfile/patch maintenance.
await withRepo(async ({ commitFiles, cwd, git, runRulesStep, tag }) => {
  await commitFiles('feat: initial monorepo', {
    'shared.json': '{"v":1}\n',
    ...monorepoFiles({ minimist: '1.2.7', oxlint: '1.0.0', patchTag: 'v1' }),
  });
  for (const tagName of ['v1.0.0', '@scope/cli@1.0.0', '@scope/util@1.0.0']) tag(tagName);

  git('checkout', '--quiet', '-b', 'topic-cfg');
  await commitFiles('chore(deps)!: breaking cfg-only tooling update', {
    ...monorepoFiles({ minimist: '1.2.7', oxlint: '2.0.0', patchTag: 'v1' }),
    'packages/cfg/patches/résolution.patch': 'cfg-only non-ascii patch\n',
  });
  git('checkout', '--quiet', 'main');
  await commitFiles('docs: bump shared.json and util readme on main', {
    'packages/util/README.md': 'util docs\n',
    'shared.json': '{"v":2}\n',
  });
  git('merge', '--quiet', '--no-ff', '-m', 'chore(deps)!: merge breaking cfg-only tooling update', 'topic-cfg');
  await commitFiles('chore(deps)!: empty breaking note', {});
  await commitFiles('chore(deps): update local semver patch', {
    'patches/semver@7.8.0.patch': '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-v0\n+v2\n',
  });
  runRulesStep();
  assert.deepEqual((await readJson(cwd, 'package.json'))['multi-release'], {
    rootFiles: { files: ['shared.json'], packages: ['@scope/cfg'], release: 'major' },
    tagFormat: "${name === '@scope/cfg' ? 'v' : name + '@'}${version}",
  });
  const patchAnalyze = await loadWorkspacePlugin(cwd);
  assert.deepEqual(
    ['cfg', 'cli', 'util', 'core'].map((n) => patchAnalyze(`packages/${n}`).release),
    ['major', 'patch', 'patch', null]
  );
  assert.equal(patchAnalyze('packages/cli').notes.includes('résolution.patch'), false);
  assert.match(patchAnalyze('packages/cli').notes, /patches\/semver@7\.8\.0\.patch/u);
  for (const tagName of ['v2.0.0', '@scope/cli@2.0.0', '@scope/util@2.0.0']) tag(tagName);

  await commitFiles('chore: scaffold untagged draft workspace and util extends config', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'README.md': 'updated\n',
    'bun.lock': monorepoFiles({ includeDraft: true, minimist: '1.2.7', oxlint: '2.0.0', patchTag: 'v2' })['bun.lock'],
    'packages/draft/package.json': JSON.stringify({ name: '@scope/draft', version: '0.0.0' }),
    'packages/util/.releaserc.json': JSON.stringify({ extends: '../../shared.json', plugins: ['@willbooster/wb'] }),
  });
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 2);

  await commitFiles('chore(deps): lock file maintenance', {
    'bun.lock': monorepoFiles({ includeDraft: true, minimist: '1.2.8', oxlint: '2.0.0', patchTag: 'v2' })['bun.lock'],
  });
  assert.equal(git('diff', '--name-only', 'HEAD~1', 'HEAD'), 'bun.lock');
  assert.match(runRulesStep(), /Cannot safely augment release configuration in packages\/util\/\.releaserc\.json/u);
  assert.deepEqual(await readJson(cwd, 'packages/util/.releaserc.json'), {
    extends: '../../shared.json',
    plugins: ['@willbooster/wb'],
  });
  const lockAnalyze = await loadWorkspacePlugin(cwd);
  assert.deepEqual(
    ['cfg', 'cli', 'util', 'core', 'draft'].map((n) => lockAnalyze(`packages/${n}`).release),
    ['patch', 'patch', 'patch', null, null]
  );
  assert.match(lockAnalyze('packages/util').notes, /bun\.lock/u);
});

console.log('Checked default-branch and forced dependency patch release rules.');

function pushChannelTag(git, tagName) {
  git('tag', tagName);
  git('notes', `--ref=semantic-release-${tagName}`, 'add', '-m', '{"channels":["main"]}', tagName);
  git('push', '--quiet', 'origin', `refs/notes/semantic-release-${tagName}`);
}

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
      return runBash(cwd, actionStep.run, {
        GITHUB_ACTION_PATH: actionDir,
        GITHUB_REF: ref,
        RUNNER_TEMP: cwd,
        ...evaluateStepEnv(ctx),
      });
    };
    const runBuildStep = (runner = 'bun', checkStatus = true) =>
      runBash(cwd, buildStep.run.replace('${{ steps.env-info.outputs.runner }}', runner), {}, checkStatus);
    const runReleaseStep = async (runner = 'bun') => {
      const fakeBin = path.join(cwd, 'node_modules/semantic-release/bin/semantic-release.js');
      await fs.mkdir(path.dirname(fakeBin), { recursive: true });
      await fs.writeFile(fakeBin, 'console.log("ran-fallback-semantic-release");\n');
      return runBash(cwd, releaseStep.run.replace('${{ steps.env-info.outputs.runner }}', runner));
    };
    await fn({ commitFiles, cwd, git, runBuildStep, runReleaseStep, runRulesStep, tag: (name) => git('tag', name) });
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
  return evaluateExpr(rawExpr, ['github', 'inputs'], { github: { token: 'test-token' }, inputs });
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
