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
  // GitHub serves such commits as well, whether a tag was moved to them or they belong to a pull request from a fork.
  const tagged = commit(action);
  git(action, 'tag', 'v2');
  const forked = commit(action);
  git(action, 'update-ref', 'refs/pull/1/head', forked);
  git(action, 'checkout', '--quiet', 'main');

  const confirmed = (name, sha) => `Origin confirmed on a branch of owner/action: ${name}@${sha}\n`;
  const foreign = (sha) => new RegExp(`^::warning::On no branch of owner/action, .*: owner/action@${sha}\n$`, 'u');
  const cases = [
    ['a release on another branch', use('owner/action', released), confirmed('owner/action', released)],
    ['an action in a directory', use('owner/action/sub', released), confirmed('owner/action/sub', released)],
    ['an unchanged action', `# comment\n${use('owner/action', old)}`, ''],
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
    [
      'an action in a renamed file',
      use('owner/action', tagged),
      '',
      { baseContent: use('owner/action', tagged), renamed: true },
    ],
    ['no action', 'jobs: {}\n', ''],
    ['a commit that only a tag has', use('owner/action', tagged), foreign(tagged)],
    ['a commit of a fork', use('owner/action', forked), foreign(forked)],
    ['a missing repository', use('owner/gone', old), /^::warning::Origin not checked: owner\/gone@/u],
    [
      'a missing base',
      use('owner/action', released),
      /^::warning::The origins .* were not checked: /u,
      { before: 'f'.repeat(40) },
    ],
  ];
  for (const [name, content, expected, options] of cases) {
    const output = await check(content, { baseContent: use('owner/action', old), ...options });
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
  if (options.renamed) await fs.rename(workflow, workflow.replace('.yml', '.yaml'));
  else await fs.writeFile(workflow, content);
  const head = commit(directory);

  const eventPath = path.join(directory, 'event.json');
  await fs.writeFile(eventPath, JSON.stringify(options.before ? { before: options.before } : { pull_request: {} }));
  const result = spawnSync('node', [path.resolve('.github/actions/check-action-origins/index.cjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_TRACE_PACKET: gitTrace,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: `owner/${path.basename(directory)}`,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_SHA: head,
      RUNNER_TEMP: root,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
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
