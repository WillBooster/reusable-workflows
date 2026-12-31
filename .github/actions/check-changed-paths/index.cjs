'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

const micromatch = require('./micromatch.cjs');

// The compare and commit APIs return at most this many files at once, so such a list may be truncated.
const MAX_FILES = 300;
const MAX_COMMITS = 20;
// Must match every path that `isLockfilePath` of create-pkg-preflight-request.cjs accepts.
const LOCKFILE_PATTERNS = [
  '**/*{.lock,.lockfile,-lock.json,.lock.json}',
  '**/{go.sum,npm-shrinkwrap.json,pnpm-lock.yaml,pom.xml,pylock.toml}',
  '**/{constraints,requirements}{,[-_.]*}.txt',
  '!**/{.git,node_modules,vendor}/**',
];

main();

async function main() {
  const paths = parsePatterns('paths');
  const pathsIgnore = parsePatterns('paths_ignore');
  const hasPatterns = paths.length > 0 || pathsIgnore.length > 0;
  const alreadySkipped = getInput('already_skipped') === 'true';
  const comparison = alreadySkipped || hasPatterns ? await fetchComparison() : undefined;
  const shouldSkip =
    (alreadySkipped && comparison !== undefined && !needsTests(comparison.files, LOCKFILE_PATTERNS, [])) ||
    (hasPatterns && (await canSkip(comparison, paths, pathsIgnore)));
  if (alreadySkipped && !shouldSkip) {
    const reason = 'Run the tests despite an earlier success, because the pull request may change a lockfile.';
    console.log(reason);
    // The summary already shows the opposite decision, which skip-duplicate-actions made before.
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\n**${reason}**\n`);
  }
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `should_skip=${shouldSkip}\n`);
}

function parsePatterns(name) {
  const patterns = JSON.parse(getInput(name) || '[]');
  assert.ok(
    Array.isArray(patterns) && patterns.every((pattern) => typeof pattern === 'string'),
    `Input '${name}' is not a JSON array of strings`
  );
  return patterns;
}

async function fetchComparison() {
  try {
    const comparison = await fetchApi(`compare/${encodeURIComponent(getInput('base'))}...${getInput('head')}`);
    assert.ok(Array.isArray(comparison.files), 'the comparison has no files');
    return comparison;
  } catch (error) {
    console.log(`::warning::Run the tests because the changes could not be read: ${error.message}`);
    return undefined;
  }
}

async function canSkip(comparison, paths, pathsIgnore) {
  if (!comparison) return false;
  try {
    if (needsTests(comparison.files, paths, pathsIgnore)) {
      console.log('Run the tests because of the files that the pull request changes.');
      return false;
    }
    // A skipped run counts as a success of its tree, which lets later runs of the same tree skip the
    // tests too, e.g., the push that merges this pull request. It must not vouch for untested code.
    if (!(await isTested(comparison.merge_base_commit.sha, paths, pathsIgnore))) {
      console.log('Run the tests because they have not succeeded for the merge base.');
      return false;
    }
    const decision = 'Skip the tests because the pull request changes no file that needs them.';
    console.log(decision);
    // The summary already shows the opposite decision, which skip-duplicate-actions made before.
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\n**${decision}**\n`);
    return true;
  } catch (error) {
    console.log(`::warning::Run the tests because the changes could not be judged: ${error.message}`);
    return false;
  }
}

/** Judges a commit as skip-duplicate-actions does for a push: skippable changes keep an earlier success valid. */
async function isTested(commitSha, paths, pathsIgnore) {
  const { workflow_id } = await fetchApi(`actions/runs/${process.env.GITHUB_RUN_ID}`);
  const fetchTestedTrees = async (query) => {
    const { workflow_runs } = await fetchApi(`actions/workflows/${workflow_id}/runs?status=success&${query}`);
    return workflow_runs.map((run) => run.head_commit?.tree_id);
  };
  // These include runs of other commits with the same tree, e.g., the head of a pull request merged
  // by squashing. The runs of a commit itself may be older than them.
  const latestTestedTrees = await fetchTestedTrees('per_page=100');

  let sha = commitSha;
  for (let i = 0; sha && i < MAX_COMMITS; i++) {
    const { commit, files, parents } = await fetchApi(`commits/${sha}`);
    const treeSha = commit.tree.sha;
    if (latestTestedTrees.includes(treeSha) || (await fetchTestedTrees(`head_sha=${sha}`)).includes(treeSha))
      return true;
    if (needsTests(files, paths, pathsIgnore)) return false;
    sha = parents[0]?.sha;
  }
  return false;
}

function needsTests(files, paths, pathsIgnore) {
  if (files.length >= MAX_FILES) return true;
  const names = files.flatMap((file) => [file.filename, file.previous_filename ?? file.filename]);
  // The same options as skip-duplicate-actions, which judges the other events.
  const options = { dot: true };
  const isIgnored = pathsIgnore.length > 0 && micromatch.not(names, pathsIgnore, options).length === 0;
  const isUnmatched = paths.length > 0 && micromatch(names, paths, options).length === 0;
  return !isIgnored && !isUnmatched;
}

async function fetchApi(path) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY } = process.env;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${getInput('token')}` },
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, `${path} responded with ${response.status}`);
  return response.json();
}

function getInput(name) {
  return process.env[`INPUT_${name.toUpperCase()}`];
}
