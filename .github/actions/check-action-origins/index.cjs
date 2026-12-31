const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ActionFiles = ['.github/workflows', ':(glob)**/action.yml', ':(glob)**/action.yaml'];
const PinnedAction = /([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?(@[0-9a-f]{40})/gu;
// In a line of a diff, whose first character is not of the file. A `#` in quotes starts no comment. This tells apart what tools
// write, not every form of YAML: who can disguise a line can also run any other code from the workflow.
const Comment = /(?<=^(?:.|(?:[^'"]|'[^']*'|"[^"]*")*\s))#.*$/u;
const EmptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ServerUrl = process.env.GITHUB_SERVER_URL;
const GitTimeoutMilliseconds = 120_000;
// The step ends after 10 minutes. Stopping earlier leaves time to report every commit that was not checked.
const Deadline = Date.now() + 8 * 60_000;

try {
  for (const [pinnedCommit, isUsed] of listPinnedCommitsOfChangedFiles()) {
    report(pinnedCommit, () => checkOrigin(...pinnedCommit.split('@'), isUsed));
  }
  // Not the exit status, which also tells of a crash or a timeout: those must not stop anything.
  if (process.exitCode && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'foreign=true\n');
} catch (error) {
  console.log(`::warning::The origins of changed GitHub Actions were not checked: ${error.message}`);
}

function report(pinnedCommit, check) {
  try {
    console.log(`${check()}: ${pinnedCommit}`);
  } catch (error) {
    console.log(`::warning::Origin not checked: ${pinnedCommit}: ${error.message}`);
  }
}

function listPinnedCommitsOfChangedFiles() {
  const { base, fetchedCommits, head } = commitsToCompare();
  return withTemporaryDirectory((directory) => {
    const inRepository = ['-C', directory];
    git(['init', '--quiet', '--bare', directory]);
    git([...inRepository, 'remote', 'add', 'origin', `${ServerUrl}/${process.env.GITHUB_REPOSITORY}`]);
    // Git downloads the files that the diff needs, and no others.
    const fetch = ['fetch', '--quiet', '--no-tags', '--depth=2', '--filter=blob:none', 'origin'];
    git([...inRepository, ...fetch, ...fetchedCommits], { env: jobTokenEnv() });
    if (process.env.INPUT_UNLESS_IN_TEST_WORKFLOW === 'true' && callsTestWorkflow(inRepository, base)) return new Map();
    const diff = ['diff', '--text', '--no-color', '--no-ext-diff', '--no-renames', '--unified=1000000'];
    const changes = git([...inRepository, ...diff, base, head, '--', ...ActionFiles], { env: jobTokenEnv() });
    // The actions of unchanged lines count too, because a change elsewhere in the file can put them into use.
    const lines = changes.split('\n').filter((line) => !line.startsWith('-'));
    // The actions of one repository, such as codeql-action, share a commit.
    const listCommits = (text) =>
      Array.from(text.matchAll(PinnedAction), ([, repository, commit]) => repository + commit);
    const usedCommits = new Set(listCommits(lines.map((line) => line.replace(Comment, '')).join('\n')));
    const pinnedCommits = new Set(listCommits(lines.join('\n')));
    return new Map(Array.from(pinnedCommits, (pinnedCommit) => [pinnedCommit, usedCommits.has(pinnedCommit)]));
  });
}

/** Whether the base commit calls `test.yml`, which checks the origins as well. The change itself must not decide it. */
function callsTestWorkflow(inRepository, base) {
  const call = '^[^#]*uses:.*WillBooster(Lab)?/reusable-workflows/\\.github/workflows/test\\.yml@';
  const grep = ['grep', '--quiet', '--ignore-case', '--extended-regexp', call, base, '--', '.github/workflows'];
  const { error, status, stderr } = runGit([...inRepository, ...grep], { env: jobTokenEnv() });
  if (error || status > 1) throw new Error(error?.message ?? stderr.trim());
  return status === 0;
}

function commitsToCompare() {
  // Its commit is the one of the base branch, which says nothing about the change.
  if (process.env.GITHUB_EVENT_NAME === 'pull_request_target') throw new Error('pull_request_target is not supported');
  const { before, pull_request: pullRequest } = readEvent();
  const head = process.env.GITHUB_SHA;
  // The merge commit of a pull request also contains what its base branch has got since the event's base commit.
  if (pullRequest) return { base: `${head}^1`, fetchedCommits: [head], head };
  if (before && !/^0+$/u.test(before)) return { base: before, fetchedCommits: [before, head], head };
  // Without a base, such as in a manual run, every action is new.
  return { base: EmptyTree, fetchedCommits: [head], head };
}

function readEvent() {
  return JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
}

/** Only for the repository of the job: the repositories of the actions must not receive the token. */
function jobTokenEnv() {
  const token = process.env.INPUT_TOKEN;
  // A public repository needs none, and the job may lack the permission to read contents.
  if (!token || readEvent().repository?.private === false) return {};
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${ServerUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

/**
 * GitHub serves the commits of a fork under the name of the original repository as well, so that a commit can be fetched
 * does not show who published it. Only those who may push to the original repository can put a commit on one of its
 * branches. A tag can be moved to a commit of a fork, but some projects also release commits that only a tag has.
 */
function checkOrigin(repository, commit, isUsed) {
  return withTemporaryDirectory((directory) => {
    // Otherwise Git would fetch a missing commit from GitHub.
    const env = { GIT_NO_LAZY_FETCH: '1' };
    // Without trees and files, nothing of the action itself is downloaded.
    git(['clone', '--quiet', '--bare', '--filter=tree:0', `https://github.com/${repository}`, directory], { env });
    // The clone has only the commits of branches and tags.
    const listRefs = ['-C', directory, 'for-each-ref', '--format=%(refname)', `--contains=${commit}`];
    const refs = git(listRefs, { env, expectedFailure: /no such commit/u });
    if (/^refs\/heads\//mu.test(refs)) return `Origin confirmed on a branch of ${repository}`;
    if (refs) return `::warning::Only a tag of ${repository} has this commit, so check that its publisher released it`;
    if (isUsed) process.exitCode = 1;
    return `::${isUsed ? 'error' : 'warning'}::No branch or tag of ${repository} has this commit, so it may come from someone else's fork. Pin the commit of a release instead, which \`git ls-remote --tags https://github.com/${repository}\` lists (the line that ends with ^{} if a tag has two)`;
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
  const { error, status, stderr, stdout } = runGit(args, { env });
  if (status === 0) return stdout;
  if (!error && expectedFailure?.test(stderr)) return '';
  throw new Error(error?.message ?? stderr.trim());
}

function runGit(args, { env }) {
  return spawnSync('git', args, {
    encoding: 'utf8',
    // Otherwise Git would ask for a password when a repository does not exist.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    maxBuffer: 100 * 1024 * 1024,
    timeout: Math.max(1, Math.min(GitTimeoutMilliseconds, Deadline - Date.now())),
  });
}
