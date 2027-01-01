import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const pullRequest = { pull_request: { base: { sha: 'base' } } };
const push = { before: 'base' };
const rejected = /^pkg-preflight rejected dependency lockfile changes with verdict: fail$/mu;
const notInspected = /^pkg-preflight did not inspect dependency lockfile changes; rerun this job: .*foo@1\.0\.0/mu;
const baseMissing = /^pkg-preflight did not inspect dependency lockfile changes; rerun this job: the base commit/mu;
const foreignWarning =
  /^::warning::.* 1 package\(s\)\..*:%0Afoo%0A::error::100%25@1\.0\.0 in bun\.lock from https:\/\/git\.example\/foo\.git$/mu;

// `responses` holds the failure kind of each response in order; the last one repeats.
const cases = [
  ['an inspected change', { event: pullRequest, responses: ['none'] }, 0],
  ['a rejected change', { event: pullRequest, responses: ['rejected'] }, 1, rejected],
  ['a package that does not exist', { event: pullRequest, responses: ['not-found'] }, 0],
  ['an unsupported package', { event: pullRequest, responses: ['unsupported'] }, 0],
  [
    'a transient failure that recovers at the last resend',
    { event: pullRequest, responses: ['transient', 'transient', 'transient', 'none'] },
    0,
  ],
  ['a transient failure before a rejection', { event: pullRequest, responses: ['transient', 'rejected'] }, 1, rejected],
  ['a package from a foreign source', { event: pullRequest, responses: ['foreign'], warning: foreignWarning }, 0],
  ['a package from our own source', { event: pullRequest, responses: ['in-house'] }, 0],
  ['a transient failure that remains', { event: pullRequest, responses: ['transient'] }, 1, notInspected],
  ['an unreachable service', { event: pullRequest, responses: [] }, 1, /did not inspect .*the request failed/u],
  [
    'a refused request',
    { event: pullRequest, responses: [], httpStatus: 400 },
    1,
    /^pkg-preflight refused .* 400\.$/mu,
  ],
  [
    'a refused request with a reason',
    {
      event: pullRequest,
      responses: [],
      httpStatus: 422,
      refusal: { message: 'Cannot read bun.lock:\n::error::##[error]' },
    },
    1,
    /^pkg-preflight refused .* 422: "Cannot read bun\.lock:\\n::error::##\\u005berror\]"\.$/mu,
  ],
  [
    'a request that the service finds invalid',
    {
      event: pullRequest,
      responses: [],
      httpStatus: 400,
      refusal: {
        message: 'Input validation failed',
        data: { issues: [{ path: ['files', 0, 'uvSettings', 'after'], message: 'Too big' }] },
      },
    },
    1,
    /^pkg-preflight refused .* 400: "Input validation failed; bun\.lock uvSettings after: Too big"\.$/mu,
  ],
  ['a base that is fetched on a retry', { event: pullRequest, responses: ['rejected'], fetchFailures: 2 }, 1, rejected],
  ['a pull request without its base', { event: pullRequest, responses: ['none'], fetchFailures: 99 }, 1, baseMissing],
  ['a push whose base disappeared', { event: push, responses: ['none'], fetchFailures: 99 }, 0],
];

const stubs = {
  git: `case "$1" in
  fetch) count="$(cat fetches 2> /dev/null || echo 0)"; echo "$((count + 1))" > fetches; [[ "$count" -ge "$FETCH_FAILURES" ]] ;;
  diff) printf 'M\\0%s\\0' "$CHANGED_FILE" ;;
  show) case "$2" in
      "FETCH_HEAD:$ADDED_FILE") echo "fatal: path '$ADDED_FILE' exists on disk, but not in 'FETCH_HEAD'" >&2; exit 128 ;;
      *:lib/uv.lock) echo "fatal: path 'lib/uv.lock' does not exist in 'HEAD'" >&2; exit 128 ;;
    esac
    echo "$2" ;;
esac`,
  curl: `for argument in "$@"; do [[ "$argument" != @* ]] || cp "\${argument#@}" sent.json; done
[[ " $* " == *" --fail-with-body "* ]] || REFUSAL=
while [[ $# -gt 0 && "$1" != --output ]]; do shift; done
[[ -s responses && $# -gt 1 ]] || { printf '%s' "$REFUSAL" > "$2"; [[ "$*" == *"--write-out %{http_code}"* ]] && printf "$HTTP_STATUS"; exit 22; }
head -n 1 responses > "$2"
if [[ "$(wc -l < responses)" -gt 1 ]]; then sed 1d responses > rest; mv rest responses; fi`,
  sleep: ':',
};

await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/pkg-preflight-'));
try {
  for (const [name, input, status, message] of cases) {
    const result = await runScript(input);
    assert.equal(result.status, status, `${name}: ${result.stderr}`);
    if (message) assert.match(result.stderr, message, name);
    else assert.equal(result.stderr, '', name);
    if (input.warning) assert.match(result.stdout, input.warning, name);
    else assert.equal(result.stdout.includes('::warning::'), input.event === push, name);
  }
  const files = { 'app/uv.lock': 'version = 1' };
  const repositorySha256 = createHash('sha256').update('owner/repository').digest('hex');
  for (const [changed, added] of [
    ['app/uv.lock'],
    ['app/pyproject.toml'],
    ['app/uv.toml'],
    ['app/uv.toml', 'app/uv.toml'],
    ['lib/pyproject.toml'],
  ]) {
    const result = await runScript({ event: pullRequest, responses: ['none'], added, changed, files });
    assert.equal(result.status, 0, `${changed}: ${result.stderr}`);
    // A setting file that the base does not have must not look like an error.
    assert.equal(result.stderr, '', changed);
    const settingsAt = (revision) => ({
      'pyproject.toml': `${revision}:app/pyproject.toml\n`,
      'uv.toml': `${revision}:app/uv.toml\n`,
    });
    const before = settingsAt('FETCH_HEAD');
    if (added) delete before['uv.toml'];
    const request = {
      path: 'app/uv.lock',
      before: 'FETCH_HEAD:app/uv.lock\n',
      after: changed === 'app/uv.lock' ? files[changed] : 'HEAD:app/uv.lock\n',
      uvSettings: { before, after: settingsAt('HEAD') },
    };
    assert.deepEqual(
      result.sent,
      changed.startsWith('app/') ? { json: { files: [request], repositorySha256 } } : undefined,
      changed
    );
  }
  console.log(`Checked the pkg-preflight request for ${cases.length} outcomes and the settings of uv.`);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

async function runScript({
  event,
  responses,
  added = '',
  changed = 'bun.lock',
  fetchFailures = 0,
  files = { 'bun.lock': '{}' },
  httpStatus = 503,
  refusal,
}) {
  const cwd = await fs.mkdtemp(path.join(root, 'case-'));
  const bin = path.join(cwd, 'bin');
  await fs.mkdir(bin);
  for (const [name, body] of Object.entries(stubs)) {
    await fs.writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  await fs.writeFile(path.join(cwd, 'event.json'), JSON.stringify(event));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await fs.writeFile(path.join(cwd, name), content);
  }
  await fs.writeFile(
    path.join(cwd, 'responses'),
    responses.map((kind) => `${JSON.stringify(toResponse(kind))}\n`).join('')
  );
  const result = spawnSync('node', [path.resolve('.github/scripts/create-pkg-preflight-request.cjs')], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      ADDED_FILE: added,
      CHANGED_FILE: changed,
      FETCH_FAILURES: String(fetchFailures),
      HTTP_STATUS: String(httpStatus),
      REFUSAL: refusal ? JSON.stringify({ json: refusal }) : '',
      GITHUB_EVENT_PATH: 'event.json',
      GITHUB_REPOSITORY: 'Owner/Repository',
      RUNNER_TEMP: cwd,
    },
  });
  const sent = await fs.readFile(path.join(cwd, 'sent.json'), 'utf8').then(
    (request) => JSON.parse(request),
    () => undefined
  );
  return { ...result, sent };
}

function toResponse(kind) {
  const failureKind = ['not-found', 'transient', 'unsupported'].includes(kind) ? kind : undefined;
  const verdict = kind === 'rejected' ? 'fail' : failureKind ? 'warn' : 'pass';
  const target = { version: '1.0.0' };
  const source = {
    name: 'foo\n::error::100%',
    version: '1.0.0',
    lockfilePath: 'bun.lock',
    registry: 'https://git.example/foo.git',
  };
  const uninspected = [];
  if (kind === 'foreign') uninspected.push({ ...source, refusals: [{ ruleId: 'unverified-source' }] });
  if (kind === 'in-house') uninspected.push({ ...source, refusals: [] });
  return {
    json: {
      verdict,
      uninspected,
      inspections: [{ verdict, failureKind, package: { name: 'foo', target } }],
    },
  };
}
