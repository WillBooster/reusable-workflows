const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ActionFiles = ['.github', ':(glob)**/action.yml', ':(glob)**/action.yaml'];
const PinnedAction = '[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}';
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
  if (!base || /^0+$/u.test(base)) return [];
  git(['fetch', '--quiet', '--depth', '1', 'origin', base]);
  const usedBefore = new Set(listActions(base));
  return new Set(listActions('HEAD').filter((action) => !usedBefore.has(action)));
}

// The file names and YAML keys around a pinned action do not matter: a match elsewhere, such as in a comment, costs only
// a needless check.
function listActions(revision) {
  // `git grep` exits with 1 when nothing matches.
  return git(['grep', '-hoE', PinnedAction, revision, '--', ...ActionFiles], /^$/u)
    .split('\n')
    .filter(Boolean);
}

/**
 * GitHub serves the commits of a fork under the name of the original repository as well, and a tag can be moved to such a
 * commit. So neither that the commit can be fetched nor that a tag points to it shows who published it. Only those who
 * may push to the original repository can put a commit on one of its branches.
 */
function checkOrigin(repository, commit) {
  const directory = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'action-origin-'));
  try {
    // Without trees and files, nothing of the action itself is downloaded.
    git(['clone', '--quiet', '--bare', '--filter=tree:0', `https://github.com/${repository}`, directory]);
    // The clone has only the commits of branches and tags.
    const listBranches = ['-C', directory, 'for-each-ref', '--count=1', `--contains=${commit}`, 'refs/heads'];
    return git(listBranches, /no such commit/u)
      ? `Origin confirmed on a branch of ${repository}`
      : `::warning::On no branch of ${repository}, so someone else may have published it; use the commit of an official release`;
  } finally {
    fs.rmSync(directory, { force: true, recursive: true });
  }
}

/** Returns an empty string when the command fails with the expected message. */
function git(args, expectedFailure) {
  // Otherwise Git would fetch a missing commit from GitHub, or ask for a password when a repository does not exist.
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  const { error, status, stderr, stdout } = spawnSync('git', args, {
    encoding: 'utf8',
    env,
    timeout: GitTimeoutMilliseconds,
  });
  if (status === 0) return stdout;
  if (!error && expectedFailure?.test(stderr)) return '';
  throw new Error(error?.message ?? stderr.trim());
}
