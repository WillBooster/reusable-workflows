'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

const micromatch = require('./micromatch.cjs');

// The compare API returns at most this many files and does not tell whether it left any out.
const MAX_COMPARED_FILES = 300;

main();

async function main() {
  const paths = parsePatterns('paths');
  const pathsIgnore = parsePatterns('paths_ignore');
  const shouldSkip = (paths.length > 0 || pathsIgnore.length > 0) && (await canSkip(paths, pathsIgnore));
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

async function canSkip(paths, pathsIgnore) {
  try {
    const { files, mergeBase } = await fetchDifference();
    // The same options as fkirc/skip-duplicate-actions, which judges the other events.
    const options = { dot: true };
    const unignoredFiles = pathsIgnore.length > 0 ? micromatch.not(files, pathsIgnore, options) : files;
    const matchedFiles = paths.length > 0 ? micromatch(files, paths, options) : files;
    if (unignoredFiles.length > 0 && matchedFiles.length > 0) {
      // The names come from the pull request, and the runner would execute workflow commands in them.
      console.log(`Run the tests because of the ${files.length} changed paths.`);
      return false;
    }
    // A skipped run counts as a success of its tree, which lets later runs of the same tree skip the
    // tests too, e.g., the push that merges this pull request. It must not vouch for untested code.
    if (!(await hasSuccessfulRun(mergeBase))) {
      console.log(`Run the tests because the merge base ${mergeBase.sha} has no successful run.`);
      return false;
    }
    console.log(`Skip the tests because none of the ${files.length} changed paths needs them.`);
    return true;
  } catch (error) {
    console.log(`::warning::Run the tests because the changes could not be judged: ${error.message}`);
    return false;
  }
}

async function fetchDifference() {
  const comparison = await fetchApi(`compare/${encodeURIComponent(getInput('base'))}...${getInput('head')}`);
  const { files, merge_base_commit: mergeBase } = comparison;
  assert.ok(files.length < MAX_COMPARED_FILES, 'the list of files may be truncated');
  return {
    files: files.flatMap((file) =>
      file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]
    ),
    mergeBase,
  };
}

async function hasSuccessfulRun(commit) {
  const { workflow_id } = await fetchApi(`actions/runs/${process.env.GITHUB_RUN_ID}`);
  // The latest runs include those of other commits with the same tree, e.g., the head of a pull
  // request merged by squashing; the runs of the commit itself may be older than them.
  const responses = await Promise.all(
    ['per_page=100', `head_sha=${commit.sha}`].map((query) =>
      fetchApi(`actions/workflows/${workflow_id}/runs?status=success&${query}`)
    )
  );
  return responses
    .flatMap((response) => response.workflow_runs)
    .some((run) => run.head_commit?.tree_id === commit.commit.tree.sha);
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
