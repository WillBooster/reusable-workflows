const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ActionFiles = ['.github', ':(glob)**/action.yml', ':(glob)**/action.yaml'];
const PinnedAction = /[\w.-]+\/[\w./-]+@[0-9a-f]{40}/gu;
const EmptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ServerUrl = process.env.GITHUB_SERVER_URL;
const GitTimeoutMilliseconds = 120_000;

try {
  for (const pinnedAction of listNewActions()) {
    const [actionPath, commit] = pinnedAction.split('@');
    const repository = actionPath.split('/').slice(0, 2).join('/');
    report(pinnedAction, () => checkOrigin(repository, commit));
  }
} catch (error) {
  console.log(`::warning::The origins of changed GitHub Actions were not checked: ${error.message}`);
}

function report(pinnedAction, check) {
  try {
    console.log(`${check()}: ${pinnedAction}`);
  } catch (error) {
    console.log(`::warning::Origin not checked: ${pinnedAction}: ${error.message}`);
  }
}

function listNewActions() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const base = event.pull_request?.base.sha ?? event.before;
  const head = process.env.GITHUB_SHA;
  // Without a base, such as in a manual run, every action is new.
  const commits = base && !/^0+$/u.test(base) ? [base, head] : [EmptyTree, head];
  return withTemporaryDirectory((directory) => {
    const inRepository = ['-C', directory];
    git(['init', '--quiet', '--bare', directory]);
    git([...inRepository, 'remote', 'add', 'origin', `${ServerUrl}/${process.env.GITHUB_REPOSITORY}`]);
    // Git downloads the files that the diff needs, and no others.
    const fetch = ['fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin'];
    git([...inRepository, ...fetch, ...commits.filter((commit) => commit !== EmptyTree)], { env: jobTokenEnv() });
    const diff = ['diff', '--text', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0'];
    const changes = git([...inRepository, ...diff, ...commits, '--', ...ActionFiles], { env: jobTokenEnv() });
    // An added comment costs only a needless check.
    const addedLines = changes.split('\n').filter((line) => line.startsWith('+'));
    return new Set(addedLines.flatMap((line) => line.match(PinnedAction) ?? []));
  });
}

/** Only for the repository of the job: the repositories of the actions must not receive the token. */
function jobTokenEnv() {
  const token = process.env.INPUT_TOKEN;
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${ServerUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

/**
 * GitHub serves the commits of a fork under the name of the original repository as well, and a tag can be moved to such a
 * commit. So neither that the commit can be fetched nor that a tag points to it shows who published it. Only those who
 * may push to the original repository can put a commit on one of its branches.
 */
function checkOrigin(repository, commit) {
  return withTemporaryDirectory((directory) => {
    // Otherwise Git would fetch a missing commit from GitHub.
    const env = { GIT_NO_LAZY_FETCH: '1' };
    // Without trees and files, nothing of the action itself is downloaded.
    git(['clone', '--quiet', '--bare', '--filter=tree:0', `https://github.com/${repository}`, directory], { env });
    // The clone has only the commits of branches and tags.
    const listBranches = ['-C', directory, 'for-each-ref', '--count=1', `--contains=${commit}`, 'refs/heads'];
    return git(listBranches, { env, expectedFailure: /no such commit/u })
      ? `Origin confirmed on a branch of ${repository}`
      : `::warning::On no branch of ${repository}, so someone else may have published it; use the commit of an official release`;
  });
}

function withTemporaryDirectory(use) {
  const directory = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'action-origins-'));
  try {
    return use(directory);
  } finally {
    fs.rmSync(directory, { force: true, recursive: true });
  }
}

/** Returns an empty string when the command fails with the expected message. */
function git(args, { env, expectedFailure } = {}) {
  const { error, status, stderr, stdout } = spawnSync('git', args, {
    encoding: 'utf8',
    // Otherwise Git would ask for a password when a repository does not exist.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    maxBuffer: 100 * 1024 * 1024,
    timeout: GitTimeoutMilliseconds,
  });
  if (status === 0) return stdout;
  if (!error && expectedFailure?.test(stderr)) return '';
  throw new Error(error?.message ?? stderr.trim());
}
