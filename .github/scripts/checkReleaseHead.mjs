import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/release.yml', 'utf8'));
const { env: jobEnv, steps } = workflow.jobs.release;
const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
assert.equal(checkouts.length, 2);
const [checkoutRef, rebuildRef] = checkouts.map((step) => step.with.ref);
assert.equal(checkoutRef, '${{ env.CHECKOUT_REF }}');
assert.equal(rebuildRef, "${{ steps.checkout.outcome == 'success' && env.CHECKOUT_REF || '' }}");

const branch = 'refs/heads/main';
assert.equal(evaluateCheckoutRef({ isPrivate: true }), branch);
assert.equal(evaluateCheckoutRef({ isPrivate: false }), '');
assert.equal(evaluateCheckoutRef({ isPrivate: true, artifactName: 'native' }), '');
assert.equal(evaluateCheckoutRef({ isPrivate: true, deleted: true }), '');
assert.equal(evaluateCheckoutRef({ isPrivate: true, attempt: '2' }), '');

const staleCheck = steps.find((step) => step.id === 'stale-check');
await checkStale({ attempt: '1', movesAfterCheckout: false, status: 0, stale: false });
await checkStale({ attempt: '2', movesAfterCheckout: false, status: 0, stale: false });
await checkStale({ attempt: '1', movesAfterCheckout: true, status: 0, stale: true });
await checkStale({ attempt: '2', movesAfterCheckout: true, status: 1, stale: false });
console.log('Checked which commit a release uses.');

function evaluateCheckoutRef({ isPrivate, artifactName = '', attempt = '1', deleted = false }) {
  const context = JSON.parse(
    JSON.stringify({
      github: { ref: branch, run_attempt: attempt, event: { deleted, repository: { private: isPrivate } } },
      inputs: { artifact_name: artifactName },
    }),
    data.reviver
  );
  const { tokens } = new Lexer(jobEnv.CHECKOUT_REF.slice(3, -2)).lex();
  const expression = new Parser(tokens, ['github', 'inputs'], []).parse();
  return JSON.parse(JSON.stringify(new Evaluator(expression, context).evaluate(), data.replacer));
}

async function checkStale({ attempt, movesAfterCheckout, status, stale }) {
  await fs.mkdir('.tmp', { recursive: true });
  const cwd = await fs.mkdtemp(path.resolve('.tmp/release-head-'));
  try {
    const origin = path.join(cwd, 'origin');
    const clone = path.join(cwd, 'clone');
    const git = (directory, ...args) => {
      const settings = [
        'user.name=check',
        'user.email=check@example.com',
        'commit.gpgSign=false',
        'core.hooksPath=/dev/null',
      ];
      const result = spawnSync('git', [...settings.flatMap((setting) => ['-c', setting]), ...args], {
        cwd: directory,
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const commit = () => git(origin, 'commit', '--quiet', '--allow-empty', '--message', 'change');
    await fs.mkdir(origin);
    git(origin, 'init', '--quiet', '--initial-branch', 'main');
    commit();
    const eventSha = git(origin, 'rev-parse', 'HEAD');
    commit();
    git(cwd, 'clone', '--quiet', origin, clone);
    const releaseSha = git(clone, 'rev-parse', 'HEAD');
    if (movesAfterCheckout) commit();

    const environmentFile = path.join(cwd, 'environment');
    const outputFile = path.join(cwd, 'output');
    await fs.writeFile(outputFile, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', staleCheck.run], {
      cwd: clone,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ENV: environmentFile,
        GITHUB_OUTPUT: outputFile,
        GITHUB_REF: branch,
        GITHUB_REF_NAME: 'main',
        GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_SHA: eventSha,
      },
    });
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(await fs.readFile(outputFile, 'utf8'), stale ? 'stale=true\n' : '');
    assert.equal(await fs.readFile(environmentFile, 'utf8'), `RELEASE_SHA=${releaseSha}\n`);
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
