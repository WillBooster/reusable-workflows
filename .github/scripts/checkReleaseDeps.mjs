import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const rulesStep = workflow.jobs.release.steps.find((step) => step.id === 'release-rules');
const releaseStep = workflow.jobs.release.steps.find((step) => step.id === 'release');
assert.ok(rulesStep && releaseStep, 'Expected release-rules and release steps in release.yml');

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

// 3. Unbundled package with runtime dependencies skips dev-only updates but releases transitive runtime lockfile updates
//    (both under Bun with bun.lock and under Node/Yarn with yarn.lock, plus package.json#release fallback in Release step).
for (const mode of ['bun', 'yarn-v1', 'yarn-berry']) {
  const isBun = mode === 'bun';
  const build = (oxlint, qs) =>
    isBun
      ? runtimeLibFiles({ inManifestRelease: true, oxlint, qs })
      : {
          '.releaserc.json': releasercJson('@semantic-release/npm'),
          ...yarnLibFiles({ berry: mode === 'yarn-berry', oxlint, qs }),
        };
  const pluginCount = async (cwd) =>
    isBun
      ? (await readJson(cwd, 'package.json')).release.plugins.length
      : (await readJson(cwd, '.releaserc.json')).plugins.length;
  const runner = isBun ? 'bun' : 'node';
  await withRepo(async ({ commitFiles, cwd, runReleaseStep, runRulesStep, tag }) => {
    await commitFiles('feat: initial lib', build('1.0.0', '6.16.1'));
    tag('v1.2.0');
    await commitFiles('chore(deps): update dependency oxlint to v1.1.0', build('1.1.0', '6.16.1'));
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 2);
    await commitFiles('chore(deps): lock file maintenance', build('1.1.0', '6.17.1'));
    if (isBun) await commitFiles('docs: note maintenance', { 'README.md': 'updated\n' });
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 3);
    if (isBun) assert.equal(await runReleaseStep(), 'ran-fallback-semantic-release\n');
  });
}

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

// 5. multi-semantic-release monorepo: routes rootFiles AND applies workspace-scoped analyzer rules only to affected workspaces.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial monorepo', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'node_modules/@semantic-release/commit-analyzer/index.js':
      'exports.analyzeCommits = (cfg, ctx) => ctx.commits.some((c) => cfg.releaseRules?.some((r) => c.message.startsWith(`${r.type}(deps):`))) ? "patch" : null;\n',
    'node_modules/@semantic-release/commit-analyzer/package.json': JSON.stringify({
      name: '@semantic-release/commit-analyzer',
      main: 'index.js',
    }),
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
      files: ['bun.lock', 'packages/cli'],
      packages: ['@scope/cli'],
    },
  });
  const [wrapperPath, wrapperOpts] = (await readJson(cwd, '.releaserc.json')).plugins[0];
  const wrapper = createRequire(import.meta.url)(wrapperPath);
  const sampleCommits = [{ message: 'chore(deps): lock file maintenance' }];
  assert.equal(
    await wrapper.analyzeCommits(wrapperOpts, { commits: sampleCommits, cwd: path.join(cwd, 'packages/cli') }),
    'patch'
  );
  assert.equal(
    await wrapper.analyzeCommits(wrapperOpts, { commits: sampleCommits, cwd: path.join(cwd, 'packages/cfg') }),
    null
  );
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

function runtimeLibFiles({ inManifestRelease = false, oxlint, qs }) {
  const pkg = {
    name: 'runtime-lib',
    scripts: { build: 'build-ts lib' },
    dependencies: { 'http-client': '1.0.0' },
    devDependencies: { oxlint },
    ...(inManifestRelease && { release: JSON.parse(releasercJson('@willbooster/wb')) }),
  };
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
    'package.json': JSON.stringify(pkg),
  };
}

function yarnLibFiles({ berry = false, oxlint, qs }) {
  return {
    'package.json': JSON.stringify({
      name: 'yarn-runtime-lib',
      scripts: { build: 'build-ts lib' },
      dependencies: { 'http-client': '1.0.0' },
      devDependencies: { oxlint },
    }),
    'yarn.lock': berry
      ? `__metadata:\n  version: 8\n\n"http-client@npm:1.0.0":\n  version: 1.0.0\n  resolution: "http-client@npm:1.0.0"\n  dependencies:\n    qs: "npm:^6.16.0"\n  checksum: hc1\n\n"oxlint@npm:${oxlint}":\n  version: ${oxlint}\n  resolution: "oxlint@npm:${oxlint}"\n  checksum: ox-${oxlint}\n\n"qs@npm:^6.16.0":\n  version: ${qs}\n  resolution: "qs@npm:${qs}"\n  checksum: qs-${qs}\n`
      : `# yarn lockfile v1\n\nhttp-client@1.0.0:\n  version "1.0.0"\n  integrity sha512-hc1\n  dependencies:\n    qs "^6.16.0"\n\noxlint@${oxlint}:\n  version "${oxlint}"\n  integrity sha512-ox-${oxlint}\n\nqs@^6.16.0:\n  version "${qs}"\n  integrity sha512-qs-${qs}\n`,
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
    const runRulesStep = ({ forceAll = false, runner = 'bun', triggerDeployWorkflow = '' } = {}) =>
      runBash(cwd, rulesStep.run.replace("${{ steps.env-info.outputs.runner == 'bun' && 'bun' || 'node' }}", runner), {
        FORCE_ALL: String(forceAll),
        RUNNER_TEMP: cwd,
        TRIGGER_DEPLOY_WORKFLOW: triggerDeployWorkflow,
      });
    const runReleaseStep = async () => {
      const fakeBin = path.join(cwd, 'node_modules/semantic-release/bin/semantic-release.js');
      await fs.mkdir(path.dirname(fakeBin), { recursive: true });
      await fs.writeFile(fakeBin, 'console.log("ran-fallback-semantic-release");\n');
      return runBash(cwd, releaseStep.run.replace('${{ steps.env-info.outputs.runner }}', 'bun'));
    };
    await fn({ commitFiles, cwd, runReleaseStep, runRulesStep, tag: (name) => git('tag', name) });
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}

function runChecked(cwd, cmd, args, extraEnv = {}) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...isolatedEnv, ...extraEnv } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function runBash(cwd, script, extraEnv = {}) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...isolatedEnv, ...extraEnv },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
