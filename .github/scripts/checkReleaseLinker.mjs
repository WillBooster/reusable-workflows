import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const { steps } = workflow.jobs.release;
const installStep = steps.find((step) => step.name === 'Install with the hoisted linker for releases to npm');
const restoreStep = steps.find((step) => step.name === 'Restore bunfig.toml');
const orderedNames = ['Build', installStep.name, 'Write release credential file', 'Release'];
assert.deepEqual(
  steps.map((step) => step.name).filter((name) => orderedNames.includes(name)),
  orderedNames
);
assert.equal(installStep.env, undefined);
assert.match(installStep.shell, /^env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash /);

const isolated = '[install]\nexact = true\nglobalStore = true\nlinker = "isolated"\n\n[test]\nroot = "test"\n';
const hoisted = '[install]\nexact = true\nlinker = "hoisted"\n\n[test]\nroot = "test"\n';
const wbPlugin = ['@semantic-release/github', ['@willbooster/wb', { pkgRoot: 'packages/a' }]];

await checkLinker({
  release: 'wb release',
  plugins: wbPlugin,
  bunfig: isolated,
  expected: hoisted,
});
await checkLinker({
  release: 'bun wb release',
  plugins: ['@semantic-release/npm'],
  bunfig: isolated,
  expected: hoisted,
});
await checkLinker({
  release: 'node scripts/prepareNpmCompatibleRelease.mjs && bun multi-semantic-release',
  plugins: wbPlugin,
  bunfig: isolated,
  expected: hoisted,
});
await checkLinker({
  release: 'wb release',
  plugins: ['@semantic-release/github'],
  bunfig: isolated,
  expected: isolated,
});
await checkLinker({
  release: 'wb release',
  plugins: undefined,
  bunfig: isolated,
  expected: hoisted,
});
await checkLinker({
  release: 'semantic-release',
  plugins: wbPlugin,
  bunfig: isolated,
  expected: isolated,
});
await checkLinker({ release: undefined, plugins: wbPlugin, bunfig: isolated, expected: isolated });
await checkLinker({ release: 'wb release', plugins: wbPlugin, bunfig: hoisted, expected: hoisted });

async function checkLinker({ release, plugins, bunfig, expected }) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-linker-'));
  try {
    // The stand-in for bun records whether the step installs.
    const env = { ...process.env, PATH: `${path.join(cwd, 'bin')}:${process.env.PATH}` };
    const run = (command, ...args) => execFileSync(command, args, { cwd, encoding: 'utf8', env });
    const runStep = (step) => run('bash', '--noprofile', '--norc', '-e', '-c', step.run);
    const readBunfig = () => fs.readFile(path.join(cwd, 'bunfig.toml'), 'utf8');
    await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { release } }));
    await fs.writeFile(path.join(cwd, 'bunfig.toml'), bunfig);
    if (plugins) await fs.writeFile(path.join(cwd, '.releaserc.json'), JSON.stringify({ plugins }));
    await fs.mkdir(path.join(cwd, 'bin'));
    await fs.writeFile(path.join(cwd, 'bin/bun'), '#!/bin/bash\necho "installed: $*"\n', {
      mode: 0o755,
    });
    await fs.mkdir(path.join(cwd, 'packages/a/node_modules'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'packages/a/package.json'), '{}');
    run('git', 'init', '--quiet');
    run('git', 'add', '--all');
    const status = run('git', 'status', '--porcelain');

    const installs = expected !== bunfig;
    assert.equal(runStep(installStep), installs ? 'installed: install --frozen-lockfile\n' : '');
    assert.deepEqual(
      (await fs.readdir(path.join(cwd, 'packages/a'))).toSorted(),
      installs ? ['package.json'] : ['node_modules', 'package.json']
    );
    assert.equal(await readBunfig(), expected);
    assert.equal(run('git', 'status', '--porcelain'), status);

    runStep(restoreStep);
    assert.equal(await readBunfig(), bunfig);
    assert.equal(run('git', 'status', '--porcelain'), status);
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
