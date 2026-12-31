import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const docs = { filename: 'docs/guide.md' };
const code = { filename: 'src/index.ts' };
const docsOnly = { paths_ignore: '["docs/**"]' };
const codeOnly = { paths: '["src/**"]' };

const cases = [
  ['only ignored files', docsOnly, { files: [docs] }, 'true'],
  ['an ignored and an unignored file', docsOnly, { files: [docs, code] }, 'false'],
  ['no file matching paths', codeOnly, { files: [docs] }, 'true'],
  ['a file matching paths', codeOnly, { files: [docs, code] }, 'false'],
  ['only ignored files that match paths', { ...docsOnly, paths: '["**"]' }, { files: [docs] }, 'true'],
  ['a file moved out of the code', docsOnly, { files: [{ ...docs, previous_filename: 'src/guide.md' }] }, 'false'],
  ['a file moved out of paths', codeOnly, { files: [{ ...docs, previous_filename: 'src/guide.md' }] }, 'false'],
  ['a dotfile', { paths_ignore: '["**/*.md"]' }, { files: [{ filename: '.github/a/.b.md' }] }, 'true'],
  ['a brace pattern', { paths_ignore: '["{.github,docs}/**/*.md"]' }, { files: [docs] }, 'true'],
  ['no patterns', { paths: '[]', paths_ignore: '[]' }, { files: [docs] }, 'false'],
  ['the longest complete list', docsOnly, { files: Array.from({ length: 299 }, () => docs) }, 'true'],
  ['a possibly truncated list', docsOnly, { files: Array.from({ length: 300 }, () => docs) }, 'false'],
  ['a change and its revert', docsOnly, { files: [] }, 'true'],
  ['a merge base with only ignored files since a success', docsOnly, { files: [docs] }, 'true', ['code-tree']],
  ['a merge base with untested code', docsOnly, { files: [docs] }, 'false', ['initial-tree']],
  ['a response without files', docsOnly, {}, 'false'],
  ['an API failure', docsOnly, undefined, 'false'],
];

/** Whether an earlier success still skips the tests of these changes. */
const lockfileCases = [
  ...[
    'bun.lock',
    'app/gradle.lockfile',
    'package-lock.json',
    'src/packages.lock.json',
    'app/pnpm-lock.yaml',
    'go.sum',
    'app/pom.xml',
    'requirements.txt',
    'app/requirements-dev.txt',
    'constraints.txt',
  ].map((filename) => [[{ filename: 'README.md' }, { filename }], 'false']),
  [[{ filename: 'README.md' }, { filename: 'package.json' }, { filename: 'my-requirements.txt' }], 'true'],
  [[{ filename: 'old.txt', previous_filename: 'app/bun.lock' }], 'false'],
  [[{ filename: 'vendor/cc/Cargo.lock' }, { filename: 'app/node_modules/a/bun.lock' }], 'true'],
  [[{ filename: 'crates/cc/Cargo.lock', previous_filename: 'vendor/cc/Cargo.lock' }], 'false'],
  [Array.from({ length: 300 }, () => docs), 'false'],
  [undefined, 'false'],
];

const commits = {
  docs: { files: [docs], parents: [{ sha: 'code' }] },
  code: { files: [code], parents: [{ sha: 'initial' }] },
};
let comparison;
let successfulTrees;
let requestedRuns = 0;
const server = Bun.serve({
  port: 0,
  routes: {
    '/repos/owner/repo/compare/:range': () =>
      comparison
        ? Response.json({ merge_base_commit: { sha: 'docs' }, ...comparison })
        : new Response('unavailable', { status: 503 }),
    '/repos/owner/repo/commits/:sha': ({ params: { sha } }) =>
      Response.json({ commit: { tree: { sha: `${sha}-tree` } }, ...commits[sha] }),
    '/repos/owner/repo/actions/runs/1': Response.json({ workflow_id: 2 }),
    '/repos/owner/repo/actions/workflows/2/runs': () => {
      requestedRuns++;
      return Response.json({ workflow_runs: successfulTrees.map((tree_id) => ({ head_commit: { tree_id } })) });
    },
  },
});
await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/changed-paths-'));
try {
  for (const [name, patterns, response, expected, trees = ['docs-tree']] of cases) {
    comparison = response;
    successfulTrees = trees;
    assert.deepEqual(await decide(patterns), { should_skip: expected }, name);
  }
  requestedRuns = 0;
  for (const [files, expected] of lockfileCases) {
    comparison = files && { files };
    const decision = await decide({ already_skipped: 'true' });
    assert.deepEqual(decision, { should_skip: expected }, JSON.stringify(files?.slice(0, 3)));
  }
  comparison = { files: [docs] };
  assert.deepEqual(await decide({ ...docsOnly, already_skipped: 'true' }), { should_skip: 'true' });
  assert.equal(requestedRuns, 0, 'A decided skip must not look for tested commits');
  assert.notEqual((await runAction({ paths_ignore: 'docs/**' })).code, 0, 'Malformed patterns must fail the job');
  console.log(`Checked the decision to skip tests for ${cases.length} pull request diffs.`);
} finally {
  await server.stop(true);
  await fs.rm(root, { recursive: true, force: true });
}

async function decide(inputs) {
  const { code: exitCode, output } = await runAction(inputs);
  assert.equal(exitCode, 0, `The action failed for ${JSON.stringify(inputs)}`);
  return output;
}

async function runAction(patterns) {
  const outputPath = path.join(root, 'output');
  await fs.writeFile(outputPath, '');
  const child = spawn('node', ['.github/actions/check-changed-paths/index.cjs'], {
    env: {
      ...process.env,
      GITHUB_API_URL: server.url.origin,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '1',
      GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
      INPUT_ALREADY_SKIPPED: patterns.already_skipped ?? 'false',
      INPUT_BASE: 'main',
      INPUT_HEAD: 'head',
      INPUT_PATHS: patterns.paths ?? '[]',
      INPUT_PATHS_IGNORE: patterns.paths_ignore ?? '[]',
      INPUT_TOKEN: 'token',
    },
    stdio: 'ignore',
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const lines = (await fs.readFile(outputPath, 'utf8')).trim().split('\n');
  return { code, output: Object.fromEntries(lines.map((line) => line.split('='))) };
}
