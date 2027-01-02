import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const rulesStep = workflow.jobs.release.steps.find((step) => step.id === 'release-rules');
const releaseStep = workflow.jobs.release.steps.find((step) => step.id === 'release');
assert.ok(rulesStep && releaseStep, 'Expected release-rules and release steps in release.yml');
assert.ok(
  rulesStep.run.length <= 20_000,
  `release-rules script length (${rulesStep.run.length}) must stay below GitHub Actions' 21,000-character limit`
);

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

// 1. Force-all mode on `release`-branch push or human `workflow_dispatch` forces every unreleased commit via rulesStep.env.FORCE_ALL.
for (const ctx of [
  { eventName: 'push', ref: 'refs/heads/release' },
  { actor: 'maintainer', eventName: 'workflow_dispatch', ref: 'refs/heads/main' },
]) {
  await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
    await commitFiles('feat: initial', {
      '.releaserc.json': releasercJson('@willbooster/wb'),
      'package.json': JSON.stringify({ name: 'grammar-pkg', devDependencies: { oxlint: '1.0.0' } }),
    });
    tag('v1.0.0');
    await commitFiles('chore: docs tweak', { 'README.md': 'hello\n' });
    runRulesStep(ctx);
    const updated = await readJson(cwd, '.releaserc.json');
    assert.equal(updated.plugins.length, 3);
    assert.deepEqual(updated.plugins[0][1].releaseRules, [
      { breaking: true, release: 'major' },
      { type: 'feat', release: 'minor' },
      { release: 'patch' },
    ]);
  });
}

// 2. Grammar repository skips dev-only updates (even across Node/Yarn runner or automated continuation dispatch),
//    while releasing crate [dependencies] updates (including external crate path + workspace inheritance) and copied grammar devDependencies.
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

// 3. Unbundled package skips dev-only updates and Bun hoisting shifts, while releasing transitive runtime lockfile updates,
//    inlined devDependencies (`build-ts lib`), and compiled Rust `Cargo.lock` updates via sub-scripts.
for (const mode of ['bun', 'yarn-v1', 'yarn-berry']) {
  const isBun = mode === 'bun';
  const build = (oxlint, qs, hoisted = true) =>
    isBun
      ? runtimeLibFiles({ hoisted, inManifestRelease: true, oxlint, qs })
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
    await commitFiles('feat: initial lib', build('1.0.0', '6.16.1', false));
    tag('v1.2.0');
    await commitFiles('chore(deps): update dependency oxlint and hoist qs', build('1.1.0', '6.16.1', true));
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 2);
    await commitFiles('chore(deps): lock file maintenance', build('1.1.0', '6.17.1', true));
    if (isBun) await commitFiles('docs: note maintenance', { 'README.md': 'updated\n' });
    runRulesStep({ runner });
    assert.equal(await pluginCount(cwd), 3);
    if (isBun) assert.equal(await runReleaseStep(), 'ran-fallback-semantic-release\n');
  });
}

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const wasmLib = (cargoVer, yamlVer) => ({
    '.releaserc.json': releasercJson('@semantic-release/npm'),
    'bun.lock': makeBunLock({
      workspaces: { '': { name: 'wasm-lib', devDependencies: { yaml: yamlVer } } },
      packages: { yaml: [`yaml@${yamlVer}`, '', {}, `sha512-${yamlVer}`] },
    }),
    'package.json': JSON.stringify({
      name: 'wasm-lib',
      scripts: { build: 'bun run build/wasm && build-ts lib', 'build/wasm': 'cargo build --locked' },
      devDependencies: { yaml: yamlVer },
    }),
    'rust/Cargo.lock': `[[package]]\nname = "crc32fast"\nversion = "${cargoVer}"\n`,
    'src/index.ts': "export { stringify } from 'yaml';\n",
  });
  await commitFiles('feat: initial wasm lib', wasmLib('1.5.0', '2.0.0'));
  tag('v1.0.0');
  await commitFiles('chore(deps): bump inlined yaml', wasmLib('1.5.0', '2.0.1'));
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);

  await commitFiles('feat: reset baseline', wasmLib('1.5.0', '2.0.1'));
  tag('v1.1.0');
  await commitFiles('chore(deps): bump rust Cargo.lock via sub-script', wasmLib('1.5.1', '2.0.1'));
  runRulesStep();
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

// 4. Bundled CLI skips lint-only devDependency bumps while releasing bundled dependency updates;
//    service detection works independently for explicit `trigger_deploy_workflow` and unoptioned default commit-analyzer.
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
    'src/index.ts': "import { Configuration } from '@yarnpkg/core';\nconsole.log(Configuration);\n",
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
  runRulesStep({ triggerDeployWorkflow: 'deploy-production.yml' });
  assert.equal((await readJson(cwd, '.releaserc.json')).plugins.length, 3);
});

await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  await commitFiles('feat: initial github-only service with default commit-analyzer custom noteKeywords', {
    '.releaserc.json': JSON.stringify({
      plugins: [
        ['@semantic-release/commit-analyzer', { parserOpts: { noteKeywords: ['BREAKING'] } }],
        '@semantic-release/github',
      ],
    }),
    'package.json': JSON.stringify({ name: 'web-service', private: true }),
  });
  tag('v1.0.0');
  await commitFiles('build(deps): update base container digest', { Dockerfile: 'FROM oven/bun:1.5.0\n' });
  runRulesStep();
  const updated = await readJson(cwd, '.releaserc.json');
  assert.equal(updated.plugins.length, 3);
  assert.ok(updated.plugins[0][1].parserOpts.breakingHeaderPattern);
  assert.deepEqual(updated.plugins[0][1].parserOpts.noteKeywords, ['BREAKING']);
});

// 5. multi-semantic-release monorepo: routes rootFiles (including changed patch paths) exclusively to affected workspaces,
//    even when caller rootFiles.packages restricts a separate root file to another workspace.
await withRepo(async ({ commitFiles, cwd, runRulesStep, tag }) => {
  const initialRoot = monorepoFiles({ oxlint: '1.0.0', patchTag: 'v1', semver: '7.8.0' });
  await commitFiles('feat: initial monorepo', {
    '.releaserc.json': releasercJson('@willbooster/wb'),
    'packages/cfg/package.json': JSON.stringify({ name: '@scope/cfg', scripts: {} }),
    'packages/cli/package.json': JSON.stringify({
      name: '@scope/cli',
      scripts: { build: 'build-ts app' },
      dependencies: { semver: '^7.8.0' },
    }),
    'shared.json': '{"v":1}\n',
    ...initialRoot,
  });
  tag('@scope/cfg@1.0.0');
  tag('@scope/cli@1.0.0');

  await commitFiles(
    'chore(deps): update dependency oxlint to v1.1.0',
    monorepoFiles({ oxlint: '1.1.0', patchTag: 'v1', semver: '7.8.0' })
  );
  runRulesStep();
  assert.deepEqual((await readJson(cwd, 'package.json'))['multi-release'], {
    rootFiles: { files: ['shared.json'], packages: ['@scope/cfg'] },
  });

  await commitFiles(
    'chore(deps): update local semver patch',
    monorepoFiles({ oxlint: '1.1.0', patchTag: 'v2', semver: '7.8.0' })
  );
  runRulesStep();
  const patchRootFiles = (await readJson(cwd, 'package.json'))['multi-release'].rootFiles;
  assert.deepEqual(patchRootFiles.packages, ['@scope/cli']);
  assert.ok(patchRootFiles.files.includes('patches/semver@7.8.0.patch'));
  tag('@scope/cli@1.0.1');

  await commitFiles(
    'chore(deps): lock file maintenance',
    monorepoFiles({ oxlint: '1.1.0', patchTag: 'v2', semver: '7.8.1' })
  );
  runRulesStep();
  assert.deepEqual((await readJson(cwd, 'package.json'))['multi-release'].rootFiles.packages, ['@scope/cli']);
});

console.log('Checked default-branch and forced dependency patch release rules.');

function releasercJson(publishPlugin) {
  return JSON.stringify({ plugins: [['@semantic-release/commit-analyzer', analyzerOptions], publishPlugin] });
}

async function readJson(cwd, relativePath) {
  return JSON.parse(await fs.readFile(path.join(cwd, relativePath), 'utf8'));
}

function grammarFiles({ cc, copiedGrammar, crossSpawn, lang, oxlint, runtime, testHelper }) {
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

function runtimeLibFiles({ hoisted = true, inManifestRelease = false, oxlint, qs }) {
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

function monorepoFiles({ oxlint, patchTag, semver }) {
  const devDependencies = { '@anolilab/multi-semantic-release': '4.6.9', oxlint };
  const patchedDependencies = { 'semver@7.8.0': 'patches/semver@7.8.0.patch' };
  return {
    'bun.lock': makeBunLock({
      patchedDependencies,
      workspaces: {
        '': { name: 'monorepo-root', devDependencies },
        'packages/cfg': { name: '@scope/cfg' },
        'packages/cli': { name: '@scope/cli', dependencies: { semver: '^7.8.0' } },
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
      'multi-release': { rootFiles: { files: ['shared.json'], packages: ['@scope/cfg'] } },
      patchedDependencies,
      workspaces: ['packages/*'],
      devDependencies,
    }),
    'patches/semver@7.8.0.patch': `--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-v0\n+${patchTag}\n`,
  };
}

function evaluatesStepIf(opts) {
  return Boolean(evaluateWorkflowExpr(rulesStep.if, opts));
}

function evaluateWorkflowExpr(
  rawExpr,
  { actor = 'renovate[bot]', defaultBranch = 'main', eventName = 'push', ref = 'refs/heads/main', stale = '' } = {}
) {
  assert.equal(typeof rawExpr, 'string', 'Expected workflow expression string');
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
  const trimmed = rawExpr.trim();
  const inner = trimmed.startsWith('${{') && trimmed.endsWith('}}') ? trimmed.slice(3, -2).trim() : trimmed;
  const { tokens } = new Lexer(inner).lex();
  const expression = new Parser(tokens, ['github', 'steps'], []).parse();
  return JSON.parse(JSON.stringify(new Evaluator(expression, context).evaluate(), data.replacer));
}

function makeBunLock({ packages, patchedDependencies, workspaces }) {
  return `${JSON.stringify({ lockfileVersion: 1, ...(patchedDependencies ? { patchedDependencies } : {}), workspaces, packages }, undefined, 2)}\n`;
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
      const ctx = { actor, defaultBranch, eventName, ref };
      assert.equal(evaluatesStepIf(ctx), true, `Expected release-rules step to run for ${JSON.stringify(ctx)}`);
      const forceAll = Boolean(evaluateWorkflowExpr(rulesStep.env?.FORCE_ALL, ctx));
      return runBash(
        cwd,
        rulesStep.run.replace("${{ steps.env-info.outputs.runner == 'bun' && 'bun' || 'node' }}", runner),
        {
          FORCE_ALL: String(forceAll),
          RUNNER_TEMP: cwd,
          TRIGGER_DEPLOY_WORKFLOW: triggerDeployWorkflow,
        }
      );
    };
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
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function runBash(cwd, script, extraEnv = {}) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...isolatedEnv, ...extraEnv },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
