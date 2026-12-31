import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/test-rust.yml', 'utf8'));
const step = Object.values(workflow.jobs)
  .flatMap((job) => job.steps ?? [])
  .find((step) => step.name?.startsWith('Reject crates.io versions'));

const fix = { ecosystem: 'rust', name: 'foo', patched: '1.0.1', affects: 'foo@1.0.0' };
// The advisory API knows `advisory`, and fails without one.
const cases = [
  ['an old version', { ageDays: 8 }, true],
  ['an old version in the first lockfile', { ageDays: 8, base: null }, true],
  ['a young version without an advisory', { advisory: { ...fix, affects: 'bar@1.0.0' } }, false],
  ['a young version that fixes the base version', { advisory: fix }, true],
  ['a young version after the first fixed one', { advisory: fix, head: '1.0.2' }, false],
  [
    'a fix whose version has build metadata',
    {
      advisory: { ...fix, patched: '300.0.12', affects: 'foo@300.0.11+3.0.7' },
      base: '300.0.11+3.0.7',
      head: '300.0.12+3.0.8',
    },
    true,
  ],
  ['a prerelease of the fixed version', { advisory: fix, head: '1.0.1-rc.1' }, false],
  ['an advisory without a fixed version', { advisory: { ...fix, patched: null } }, false],
  ['a young version whose number only starts like the fixed one', { advisory: { ...fix, patched: '1.0.10' } }, false],
  ['a fix of another crate in the same advisory', { advisory: { ...fix, name: 'bar' } }, false],
  ['a fix of a package in another ecosystem', { advisory: { ...fix, ecosystem: 'npm' } }, false],
  ['a withdrawn advisory', { advisory: { ...fix, withdrawnAt: '2026-01-01T00:00:00Z' } }, false],
  ['a fix of a version that the base does not have', { advisory: fix, base: '0.9.0' }, false],
  ['a new crate', { advisory: fix, base: undefined }, false],
  ['an unavailable advisory API', {}, false],
  ['an admitted version', { admission: { json: { isAdmitted: true } } }, true],
  ['a version that is not admitted', { admission: { json: { isAdmitted: false } } }, false],
  ['an unexpected answer about the admission', { admission: { isAdmitted: true } }, false],
  ['an empty answer about the admission', { admission: '' }, false],
];

const curlStub = `#!/usr/bin/env bun
const { admission, ageDays = 1, advisory, head } = JSON.parse(process.env.FIXTURE);
const args = process.argv.slice(2);
if (args.some((arg) => arg.startsWith('https://index.crates.io/'))) {
  const pubtime = new Date(Date.now() - ageDays * 86_400_000 - 60_000).toISOString().replace(/\\.\\d+Z$/, 'Z');
  console.log(JSON.stringify({ name: 'foo', vers: head, pubtime }));
} else if (args.includes('https://pkg-preflight.up.railway.app/rpc/isAdmitted')) {
  console.error('isAdmitted');
  const { json } = JSON.parse(args[args.indexOf('--data-binary') + 1]);
  if (admission === undefined || !Bun.deepEquals(json, { ecosystem: 'cargo', name: 'foo', version: head })) process.exit(22);
  await Bun.write(args[args.indexOf('--output') + 1], admission && JSON.stringify(admission));
} else {
  const isAdvisoryRequest = ['ecosystem=rust', 'type=reviewed', 'https://api.github.com/advisories'].every((arg) => args.includes(arg));
  if (!advisory || !isAdvisoryRequest) process.exit(22);
  const { ecosystem, name, patched, withdrawnAt = null } = advisory;
  const vulnerabilities = [{ package: { ecosystem, name }, first_patched_version: patched }];
  const advisories = args.includes('affects=' + advisory.affects) ? [{ withdrawn_at: withdrawnAt, vulnerabilities }] : [];
  await Bun.write(args[args.indexOf('--output') + 1], JSON.stringify(advisories));
}
`;

await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/crate-publish-age-'));
try {
  for (const [name, fixture, allowed] of cases) {
    const input = { base: '1.0.0', head: '1.0.1', ...fixture };
    const result = await runStep(input);
    assert.equal(result.status, allowed ? 0 : 1, `${name}: ${result.stdout}${result.stderr}`);
    // A slow admission service must not hold up a fix that an advisory names.
    if (allowed && fixture.advisory) assert.doesNotMatch(result.stderr, /isAdmitted/, name);
    assert.equal(result.stdout.includes(`::error::foo ${input.head} was published 1 day`), !allowed, name);
    if (!allowed) assert.equal(result.stdout.includes('::warning::'), fixture.admission?.json === undefined, name);
  }
  console.log(`Checked the publish age of a crate for ${cases.length} cases.`);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

async function runStep({ base, ...fixture }) {
  const cwd = await fs.mkdtemp(path.join(root, 'case-'));
  const bin = path.join(cwd, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'curl'), curlStub, { mode: 0o755 });
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd });
  git('init', '--quiet');
  for (const version of [base, fixture.head]) {
    await fs.writeFile(path.join(cwd, 'Cargo.lock'), version ? toLockfile(version) : 'version = 4\n');
    if (version === null) await fs.rename(path.join(cwd, 'Cargo.lock'), path.join(cwd, 'other'));
    git('add', '--all', ':!bin');
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--message', 'lockfile');
  }
  return spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', step.run], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      EXCLUDED_CRATES: '',
      FIXTURE: JSON.stringify(fixture),
      GITHUB_TOKEN: 'token',
      MIN_AGE_DAYS: String(step.env.MIN_AGE_DAYS),
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: bin,
    },
  });
}

function toLockfile(version) {
  return `version = 4

[[package]]
name = "foo"
version = "${version}"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "00"
`;
}
