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
  ['a head that the base already contains', docsOnly, { ahead_by: 0, files: [] }, 'false'],
  ['a response without files', docsOnly, {}, 'false'],
  ['an API failure', docsOnly, undefined, 'false'],
];

let body;
const server = Bun.serve({
  port: 0,
  fetch: () => (body ? Response.json({ ahead_by: 1, ...body }) : new Response('unavailable', { status: 503 })),
});
await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/changed-paths-'));
try {
  for (const [name, patterns, response, expected] of cases) {
    body = response;
    const { code: exitCode, output } = await runAction(patterns);
    assert.equal(exitCode, 0, name);
    assert.equal(output, `should_skip=${expected}\n`, name);
  }
  assert.notEqual((await runAction({ paths_ignore: 'docs/**' })).code, 0, 'Malformed patterns must fail the job');
  console.log(`Checked the decision to skip tests for ${cases.length} pull request diffs.`);
} finally {
  await server.stop(true);
  await fs.rm(root, { recursive: true, force: true });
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
      INPUT_BASE: 'main',
      INPUT_HEAD: 'head',
      INPUT_PATHS: patterns.paths ?? '[]',
      INPUT_PATHS_IGNORE: patterns.paths_ignore ?? '[]',
      INPUT_TOKEN: 'token',
    },
    stdio: 'ignore',
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  return { code, output: await fs.readFile(outputPath, 'utf8') };
}
