import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const { steps } = workflow.jobs.release;
const moveStep = steps.find((step) => step.name === 'Move to the current branch head');
const staleCheck = steps.find((step) => step.id === 'stale-check');
const branch = 'refs/heads/main';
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

assert.equal(movesToHead({}), true);
assert.equal(movesToHead({ isPrivate: false }), false);
assert.equal(movesToHead({ artifactName: 'native' }), false);
assert.equal(movesToHead({ attempt: '2' }), false);
assert.equal(movesToHead({ deleted: true }), false);
assert.equal(movesToHead({ ref: 'refs/tags/v1.0.0' }), false);

await checkRelease({ whileWaiting: 'merge', expected: { head: 'current', status: 0, output: '' } });
await checkRelease({
  whileWaiting: 'merge',
  duringBuild: 'merge',
  expected: { head: 'current', status: 0, output: 'stale=true\n' },
});
await checkRelease({ whileWaiting: 'delete', expected: { head: 'event', status: 0, output: 'stale=true\n' } });
await checkRelease({ attempt: '2', expected: { head: 'event', status: 0, output: '' } });
await checkRelease({ attempt: '2', whileWaiting: 'merge', expected: { head: 'event', status: 1, output: '' } });
console.log('Checked which commit a release uses.');

function movesToHead({ isPrivate = true, artifactName = '', attempt = '1', deleted = false, ref = branch }) {
  const context = JSON.parse(
    JSON.stringify({
      github: { ref, run_attempt: attempt, event: { deleted, repository: { private: isPrivate } } },
      inputs: { artifact_name: artifactName },
    }),
    data.reviver
  );
  const { tokens } = new Lexer(moveStep.if.slice(3, -2)).lex();
  const expression = new Parser(tokens, ['github', 'inputs'], []).parse();
  return JSON.parse(JSON.stringify(new Evaluator(expression, context).evaluate(), data.replacer));
}

async function checkRelease({ attempt = '1', whileWaiting, duringBuild, expected }) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-head-'));
  try {
    const origin = path.join(cwd, 'origin');
    const clone = path.join(cwd, 'clone');
    const git = (directory, ...args) => {
      const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8', env: isolatedEnv });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const change = {
      merge: () => git(origin, 'commit', '--quiet', '--allow-empty', '--message', 'change'),
      delete: () => git(origin, 'branch', '--delete', '--force', 'main'),
    };
    await fs.mkdir(origin);
    git(origin, 'init', '--quiet', '--initial-branch', 'main');
    change.merge();
    const eventSha = git(origin, 'rev-parse', 'HEAD');
    git(cwd, 'clone', '--quiet', origin, clone);
    if (whileWaiting === 'delete') git(origin, 'switch', '--quiet', '--create', 'other');
    if (whileWaiting) change[whileWaiting]();
    const headSha = { current: git(origin, 'rev-parse', 'HEAD'), event: eventSha }[expected.head];

    const environmentFile = path.join(cwd, 'environment');
    const outputFile = path.join(cwd, 'output');
    await fs.writeFile(outputFile, '');
    const runStep = (step) =>
      spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', step.run.replace('sleep 5', 'true')], {
        cwd: clone,
        encoding: 'utf8',
        env: {
          ...isolatedEnv,
          GITHUB_ENV: environmentFile,
          GITHUB_OUTPUT: outputFile,
          GITHUB_REF: branch,
          GITHUB_REF_NAME: 'main',
          GITHUB_RUN_ATTEMPT: attempt,
          GITHUB_SHA: eventSha,
        },
      });
    if (movesToHead({ attempt })) {
      git(clone, 'remote', 'set-url', 'origin', path.join(cwd, 'unreachable'));
      assert.notEqual(runStep(moveStep).status, 0);
      git(clone, 'remote', 'set-url', 'origin', origin);
      assert.equal(runStep(moveStep).status, 0);
    }
    if (duringBuild) change[duringBuild]();
    const result = runStep(staleCheck);
    assert.equal(result.status, expected.status, result.stdout + result.stderr);
    assert.equal(await fs.readFile(outputFile, 'utf8'), expected.output);
    assert.equal(await fs.readFile(environmentFile, 'utf8'), `RELEASE_SHA=${headSha}\n`);
    assert.equal(git(clone, 'branch', '--show-current'), 'main');
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
