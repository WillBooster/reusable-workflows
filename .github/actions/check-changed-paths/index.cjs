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
  let files;
  try {
    files = await fetchChangedFiles();
  } catch (error) {
    console.log(`::warning::Run the tests because the changed files are unavailable: ${error.message}`);
    return false;
  }

  // The same options as fkirc/skip-duplicate-actions, which judges the other events.
  const options = { dot: true };
  const unignoredFiles = pathsIgnore.length > 0 ? micromatch.not(files, pathsIgnore, options) : files;
  const matchedFiles = paths.length > 0 ? micromatch(files, paths, options) : files;
  const shouldSkip = unignoredFiles.length === 0 || matchedFiles.length === 0;
  console.log(`${shouldSkip ? 'Skip' : 'Run'} the tests for the changed files:\n${files.join('\n')}`);
  return shouldSkip;
}

async function fetchChangedFiles() {
  const { GITHUB_API_URL, GITHUB_REPOSITORY } = process.env;
  const range = `${encodeURIComponent(getInput('base'))}...${getInput('head')}`;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/compare/${range}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${getInput('token')}` },
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, `the compare API responded with ${response.status}`);
  const { ahead_by, files } = await response.json();
  assert.ok(files.length < MAX_COMPARED_FILES, 'the list of files may be truncated');
  // The base branch already contains the head once the pull request is merged, which says nothing
  // about whether the tests ever ran for it.
  assert.ok(ahead_by > 0, 'the base already contains the head');
  return files.flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
}

function getInput(name) {
  return process.env[`INPUT_${name.toUpperCase()}`];
}
