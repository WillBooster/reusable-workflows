import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/action-origins-'));
const gitConfig = path.join(root, 'gitconfig');
const gitTrace = path.join(root, 'trace');
try {
  await fs.writeFile(
    gitConfig,
    `[url "file://${path.join(root, 'github')}/"]\n  insteadOf = https://github.com/\n[uploadpack]\n  allowFilter = true\n  allowAnySHA1InWant = true\n`
  );
  const action = path.join(root, 'github/owner/action');
  await fs.mkdir(action, { recursive: true });
  git(action, 'init', '--quiet', '--initial-branch=main');
  const old = commit(action);
  git(action, 'checkout', '--quiet', '-b', 'releases/v1');
  const released = commit(action);
  git(action, 'checkout', '--quiet', '--detach');
  // GitHub serves such commits as well.
  const tagged = commit(action);
  git(action, 'tag', 'v2');
  const forked = commit(action);
  git(action, 'update-ref', 'refs/pull/1/head', forked);
  git(action, 'checkout', '--quiet', 'main');

  const confirmed = (name, sha) => `Origin confirmed on a branch of owner/action: ${name}@${sha}\n`;
  const foreign = (sha) => new RegExp(`^::error::No branch or tag of owner/action .*: owner/action@${sha}\n$`, 'u');
  const useTestWorkflow = '#\n    uses: WillBooster/reusable-workflows/.github/workflows/test.yml@main\n';
  const cases = [
    ['a release on another branch', use('owner/action', released), confirmed('owner/action', released)],
    ['an action in a directory', use('owner/action/sub', released), confirmed('owner/action', released)],
    ['an unchanged action in a changed file', `# comment\n${use('owner/action', old)}`, confirmed('owner/action', old)],
    ['an unchanged file', use('owner/action', old), ''],
    [
      'an action that was a comment',
      use('owner/action', released),
      confirmed('owner/action', released),
      { baseContent: use('owner/action', released).replace('- uses', '# - uses') },
    ],
    [
      'an action that an earlier line only mentions',
      use('owner/action', released),
      confirmed('owner/action', released),
      { baseContent: use('owner/action', old).replace('# v1', `# not owner/action@${released}`) },
    ],
    ['no base', use('owner/action', old), confirmed('owner/action', old), { before: '0'.repeat(40) }],
    ['no action', 'jobs: {}\n', ''],
    [
      'a commit that only a tag has',
      use('owner/action', tagged),
      new RegExp(`^::warning::Only a tag of owner/action .*: owner/action@${tagged}\n$`, 'u'),
    ],
    [
      'a commit of a fork in a comment',
      `# ${use('owner/action', forked).trim().split('\n').at(-1)}\n`,
      new RegExp(`^::warning::No branch or tag of owner/action .*: owner/action@${forked}\n$`, 'u'),
    ],
    [
      'a commit of a fork in another style',
      `      - { name: 'a #b', uses: owner/action@${forked} }\n`,
      foreign(forked),
      { isForeign: true },
    ],
    [
      'a commit of a fork after a confirmed action',
      `      - uses: 'owner/action@${released}' # was owner/action@${forked}\n`,
      new RegExp(
        `^Origin confirmed .*\n::warning::No branch or tag of owner/action .*: owner/action@${forked}\n$`,
        'u'
      ),
    ],
    [
      'a repository whose test workflow runs the check',
      use('owner/action', forked),
      '',
      { baseContent: useTestWorkflow, unlessInTestWorkflow: true },
    ],
    [
      'a repository that calls the test workflow of the mirror',
      use('owner/action', forked),
      '',
      { baseContent: useTestWorkflow.replace('WillBooster', 'WillBoosterLab'), unlessInTestWorkflow: true },
    ],
    [
      'a change that adds the test workflow',
      `${useTestWorkflow}${use('owner/action', forked)}`,
      foreign(forked),
      { isForeign: true, unlessInTestWorkflow: true },
    ],
    [
      'the event pull_request_target',
      use('owner/action', forked),
      /^::warning::The origins .* were not checked: pull_request_target/u,
      { eventName: 'pull_request_target' },
    ],
    ['a commit of a fork', use('owner/action', forked), foreign(forked), { isForeign: true }],
    ['a missing repository', use('owner/gone', old), /^::warning::Origin not checked: owner\/gone@/u],
    [
      'a missing base',
      use('owner/action', released),
      /^::warning::The origins .* were not checked: /u,
      { before: 'f'.repeat(40) },
    ],
  ];
  for (const [name, content, expected, options] of cases) {
    const { isForeign, output } = await check(content, { baseContent: use('owner/action', old), ...options });
    assert.equal(isForeign, options?.isForeign ?? false, name);
    if (typeof expected === 'string') assert.equal(output, expected, name);
    else assert.match(output, expected, name);
  }
  assert.match(await fs.readFile(gitTrace, 'utf8'), /> filter tree:0/u);
} finally {
  await fs.rm(root, { force: true, recursive: true });
}

async function check(content, options) {
  const directory = await fs.mkdtemp(path.join(root, 'github/owner/repository-'));
  const workflow = path.join(directory, '.github/workflows/test.yml');
  await fs.mkdir(path.dirname(workflow), { recursive: true });
  git(directory, 'init', '--quiet');
  await fs.writeFile(workflow, options.baseContent);
  commit(directory);
  await fs.writeFile(workflow, content);
  const head = commit(directory);

  const eventPath = path.join(directory, 'event.json');
  const outputPath = path.join(directory, 'output');
  await fs.writeFile(outputPath, '');
  await fs.writeFile(eventPath, JSON.stringify(options.before ? { before: options.before } : { pull_request: {} }));
  const result = spawnSync('node', [path.resolve('.github/actions/check-action-origins/index.cjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_TRACE_PACKET: gitTrace,
      GITHUB_EVENT_NAME: options.eventName ?? 'pull_request',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: `owner/${path.basename(directory)}`,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_SHA: head,
      INPUT_UNLESS_IN_TEST_WORKFLOW: String(options.unlessInTestWorkflow ?? false),
      RUNNER_TEMP: root,
    },
  });
  const isForeign = (await fs.readFile(outputPath, 'utf8')) === 'foreign=true\n';
  assert.equal(result.status, isForeign ? 1 : 0, result.stderr);
  return { isForeign, output: result.stdout };
}

function use(action, sha) {
  return `jobs:\n  test:\n    steps:\n      - uses: ${action}@${sha} # v1\n`;
}

function commit(directory) {
  git(directory, 'add', '.');
  const author = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null'];
  git(directory, ...author, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '--message', crypto.randomUUID());
  return git(directory, 'rev-parse', 'HEAD').trim();
}

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
}
