import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const { steps } = workflow.jobs.release;
const chooseStep = steps.find((step) => step.name === 'Choose the hoisted linker for releases to npm');
const restoreStep = steps.find((step) => step.name === 'Restore bunfig.toml');
assert.ok(steps.indexOf(chooseStep) < steps.findIndex((step) => step.name === 'Install dependencies'));

const isolated = '[install]\nexact = true\nglobalStore = true\nlinker = "isolated"\n\n[test]\nroot = "test"\n';
const hoisted = '[install]\nexact = true\nlinker = "hoisted"\n\n[test]\nroot = "test"\n';
const wbPlugin = ['@semantic-release/github', ['@willbooster/wb', { pkgRoot: 'packages/a' }]];

await checkLinker({ release: 'wb release', plugins: wbPlugin, bunfig: isolated, expected: hoisted });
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
await checkLinker({ release: 'wb release', plugins: undefined, bunfig: isolated, expected: isolated });
await checkLinker({ release: 'semantic-release', plugins: wbPlugin, bunfig: isolated, expected: isolated });
await checkLinker({ release: undefined, plugins: wbPlugin, bunfig: isolated, expected: isolated });
await checkLinker({ release: 'wb release', plugins: wbPlugin, bunfig: hoisted, expected: hoisted });
await checkLinker({ release: 'wb release', plugins: wbPlugin, bunfig: isolated, expected: hoisted, untracked: true });

async function checkLinker({ release, plugins, bunfig, expected, untracked = false }) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-linker-'));
  try {
    const run = (command, ...args) => execFileSync(command, args, { cwd, encoding: 'utf8' });
    const runStep = (step) => run('bash', '--noprofile', '--norc', '-e', '-c', step.run);
    const readBunfig = () => fs.readFile(path.join(cwd, 'bunfig.toml'), 'utf8');
    await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { release } }));
    await fs.writeFile(path.join(cwd, 'bunfig.toml'), bunfig);
    if (plugins) await fs.writeFile(path.join(cwd, '.releaserc.json'), JSON.stringify({ plugins }));
    run('git', 'init', '--quiet');
    run('git', 'add', '--all');
    if (untracked) run('git', 'rm', '--quiet', '--cached', 'bunfig.toml');
    const status = run('git', 'status', '--porcelain');

    runStep(chooseStep);
    assert.equal(await readBunfig(), expected);
    assert.equal(run('git', 'status', '--porcelain'), status);

    runStep(restoreStep);
    assert.equal(await readBunfig(), untracked ? expected : bunfig);
    assert.equal(run('git', 'status', '--porcelain'), status);
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
