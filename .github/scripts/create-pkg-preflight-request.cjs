const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MaxFilesPerRequest = 100;
const PkgPreflightUrl = 'https://pkg-preflight.up.railway.app';
const PkgPreflightRetryAttempts = 5;
const PkgPreflightRetryDelaySeconds = 10;
const BaseFetchAttempts = 4;
const BaseFetchRetryDelaySeconds = 10;
const MaxReportedIssues = 5;
const TransientFailureResends = 3;
const TransientFailureResendDelaySeconds = 30;
const KnownLockfileNames = new Set([
  'constraints.txt',
  'go.sum',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pom.xml',
  'pylock.toml',
  'requirements.txt',
]);
// These can let uv build packages from source, also when the lockfile stays the same.
const UvSettingFileNames = ['pyproject.toml', 'uv.toml'];

const event = readGitHubEvent();
const base = event?.pull_request?.base?.sha ?? event?.before ?? process.env.GITHUB_BASE_REF;
if (!base || /^0+$/u.test(base)) process.exit(0);
const baseFetchError = fetchBase(base);
if (baseFetchError) {
  // A force push can make the previous head of a branch disappear, so only a pull request must have its base.
  if (event?.pull_request) failAsNotInspected(`the base commit could not be fetched: ${baseFetchError.message}`);
  console.log('::warning::Skipped the pkg-preflight inspection, because the base commit could not be fetched.');
  process.exit(0);
}

const allChangedFiles = listChangedFiles(event);
const changedLockfiles = allChangedFiles.filter(
  (file) => isLockfilePath(file.path) || (file.beforePath !== undefined && isLockfilePath(file.beforePath))
);
const changedFiles = [...changedLockfiles, ...listUnchangedUvLockfiles(allChangedFiles, changedLockfiles)];
if (changedFiles.length === 0) {
  console.log('No supported lockfile changes found.');
  process.exit(0);
}

// Without it, pkg-preflight accepts the versions that this repository reverted.
const repositorySha256 = createHash('sha256').update(process.env.GITHUB_REPOSITORY.toLowerCase()).digest('hex');
const requestDir = path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'pkg-preflight-requests');
fs.rmSync(requestDir, { recursive: true, force: true });
fs.mkdirSync(requestDir, { recursive: true });
for (let index = 0; index < changedFiles.length; index += MaxFilesPerRequest) {
  const files = changedFiles.slice(index, index + MaxFilesPerRequest).map((file) => ({
    path: file.path,
    // Keep these undefined for new/deleted files because the API schema accepts an optional string, not null.
    before: readFileAt('FETCH_HEAD', file.beforePath ?? file.path),
    // Deleted lockfiles have no `after` content; pkg-preflight uses their `before` packages as the
    // baseline for replacement lockfiles (e.g. a yarn-to-bun migration).
    after: file.deleted ? undefined : (file.after ?? fs.readFileSync(file.path, 'utf8')),
    uvSettings: readUvSettings(file),
  }));
  fs.writeFileSync(
    path.join(requestDir, `${index / MaxFilesPerRequest}.json`),
    JSON.stringify({ json: { files, repositorySha256 } })
  );
}

const notInspected = [];
for (const requestPath of fs
  .readdirSync(requestDir)
  .sort()
  .map((fileName) => path.join(requestDir, fileName))) {
  const { reason, response, verdict } = inspect(requestPath);
  if (response) console.log(response);

  if (verdict === 'fail') {
    console.error(`pkg-preflight rejected dependency lockfile changes with verdict: ${verdict}`);
    process.exit(1);
  }
  if (response) warnAboutForeignPackages(listForeignPackages(response));
  if (reason) notInspected.push(reason);
}
if (notInspected.length > 0) failAsNotInspected(notInspected.join('; '));

function inspect(requestPath) {
  for (let resends = 0; ; resends += 1) {
    const { error, response } = postRequest(requestPath);
    if (error) return { reason: `the request failed: ${error.message}` };
    const { inspections, verdict } = JSON.parse(response).json;
    const failures = inspections
      .filter((inspection) => inspection.failureKind === 'transient')
      .map((inspection) => `${inspection.package.name}@${inspection.package.target.version}`);
    if (verdict === 'fail' || failures.length === 0) return { response, verdict };
    if (resends >= TransientFailureResends) {
      return { reason: `the inspection of ${failures.join(', ')} kept failing`, response, verdict };
    }
    sleep(TransientFailureResendDelaySeconds);
  }
}

function listForeignPackages(response) {
  return JSON.parse(response).json.uninspected.filter(({ refusals }) =>
    refusals.some(({ ruleId }) => ruleId === 'unverified-source')
  );
}

function warnAboutForeignPackages(packages) {
  if (packages.length === 0) return;
  const lines = [
    // GitHub cuts off a long message, so the number comes first.
    `pkg-preflight cannot verify the source of ${packages.length} package(s). Check by hand all that the log of this step lists under "uninspected" with "unverified-source":`,
    ...packages.map((pkg) => `${pkg.name}@${pkg.version} in ${pkg.lockfilePath} from ${pkg.registry}`),
  ];
  // GitHub needs these escapes to show several lines, and they keep a name in a lockfile from adding a command.
  const message = lines.join('\n').replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::warning::${message}`);
}

// Automation outside this repository recognizes this message and reruns the job instead of repairing the change.
function failAsNotInspected(reason) {
  console.error(`pkg-preflight did not inspect dependency lockfile changes; rerun this job: ${reason}`);
  process.exit(1);
}

function fetchBase(base) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      execFileSync('git', ['fetch', '--depth', '1', 'origin', base], { stdio: ['ignore', 'ignore', 'pipe'] });
      return undefined;
    } catch (error) {
      if (attempt >= BaseFetchAttempts) return error;
    }
    sleep(BaseFetchRetryDelaySeconds);
  }
}

function sleep(seconds) {
  execFileSync('sleep', [String(seconds)]);
}

function listChangedFiles(event) {
  const pullRequestNumber = event?.pull_request?.number;
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;

  if (pullRequestNumber && token && repository) {
    try {
      const { changedFiles, totalFetched } = listPullRequestChangedFiles({ pullRequestNumber, repository, token });

      if (event.pull_request.changed_files > totalFetched) {
        return listGitChangedFiles();
      }

      return changedFiles;
    } catch (error) {
      console.error(`Failed to list PR files for pkg-preflight; falling back to git diff: ${error.message}`);
      return listGitChangedFiles();
    }
  }

  return listGitChangedFiles();
}

function listPullRequestChangedFiles({ pullRequestNumber, repository, token }) {
  const apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const changedFiles = [];
  let totalFetched = 0;

  for (let page = 1; ; page += 1) {
    const response = execFileSync(
      'curl',
      [
        '--fail',
        '--max-time',
        '60',
        '--show-error',
        '--silent',
        '-H',
        `authorization: Bearer ${token}`,
        '-H',
        'accept: application/vnd.github+json',
        `${apiUrl}/repos/${repository}/pulls/${pullRequestNumber}/files?per_page=100&page=${page}`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    const files = JSON.parse(response);
    totalFetched += files.length;
    changedFiles.push(
      ...files
        .filter(
          (file) =>
            file.status === 'added' ||
            file.status === 'modified' ||
            file.status === 'renamed' ||
            file.status === 'removed'
        )
        .map((file) => ({
          path: file.filename,
          beforePath: file.status === 'renamed' ? file.previous_filename : undefined,
          deleted: file.status === 'removed',
        }))
        .filter((file) => file.path)
    );

    if (files.length < 100) {
      return { changedFiles, totalFetched };
    }
  }
}

function listGitChangedFiles() {
  const records = execFileSync('git', ['diff', '-z', '--name-status', '--diff-filter=AMRD', 'FETCH_HEAD'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
  const changedFiles = [];

  for (let index = 0; index < records.length; index += 1) {
    const status = records[index];

    if (!status) {
      continue;
    }

    if (status.startsWith('R')) {
      const beforePath = records[index + 1];
      const filePath = records[index + 2];
      index += 2;

      if (beforePath && filePath) {
        changedFiles.push({ path: filePath, beforePath });
      }
      continue;
    }

    const filePath = records[index + 1];
    index += 1;

    if (filePath) {
      changedFiles.push({ path: filePath, deleted: status.startsWith('D') });
    }
  }

  return changedFiles;
}

function listUnchangedUvLockfiles(changedFiles, changedLockfiles) {
  const settingPaths = changedFiles
    .flatMap((file) => [file.path, file.beforePath])
    .filter((filePath) => filePath && UvSettingFileNames.includes(path.basename(filePath)));
  const lockfilePaths = new Set(settingPaths.map((filePath) => path.join(path.dirname(filePath), 'uv.lock')));
  return [...lockfilePaths]
    .filter(
      (lockfilePath) => isLockfilePath(lockfilePath) && !changedLockfiles.some((file) => file.path === lockfilePath)
    )
    .map((lockfilePath) => ({ path: lockfilePath, after: readFileAt('HEAD', lockfilePath) }))
    .filter((file) => file.after !== undefined);
}

function readUvSettings({ path: filePath, beforePath = filePath }) {
  if (path.basename(filePath) !== 'uv.lock') return undefined;
  // From Git on both sides, because a link in the checkout could point to a file outside the repository.
  const readAll = (revision, lockfilePath) =>
    Object.fromEntries(
      UvSettingFileNames.map((fileName) => [
        fileName,
        readFileAt(revision, path.join(path.dirname(lockfilePath), fileName)),
      ])
    );
  return { before: readAll('FETCH_HEAD', beforePath), after: readAll('HEAD', filePath) };
}

function isLockfilePath(filePath) {
  const normalizedPath = filePath.replaceAll('\\', '/');
  const pathParts = normalizedPath.split('/');
  const basename = pathParts.at(-1);

  return (
    !pathParts.some((part) => part === '.git' || part === 'node_modules' || part === 'vendor') &&
    basename !== undefined &&
    (KnownLockfileNames.has(basename) ||
      basename.endsWith('.lock') ||
      basename.endsWith('.lockfile') ||
      basename.endsWith('-lock.json') ||
      basename.endsWith('.lock.json') ||
      /^requirements[-_.].+\.txt$/u.test(basename) ||
      /^constraints[-_.].+\.txt$/u.test(basename))
  );
}

function postRequest(requestPath) {
  const responsePath = `${requestPath}.response`;
  try {
    execFileSync(
      'curl',
      [
        '--fail-with-body',
        // --retry alone gives up on a connection reset.
        '--retry-all-errors',
        // curl discards a partial body before a retry only from a file; on stdout it would precede the next response.
        '--output',
        responsePath,
        // Railway's proxy allows roughly 300 seconds per request; stay just below it so large
        // uncached lockfile diffs can finish while retries make incremental progress via the
        // service's persistent scan cache.
        '--max-time',
        '280',
        '--retry',
        String(PkgPreflightRetryAttempts),
        '--retry-delay',
        String(PkgPreflightRetryDelaySeconds),
        '--show-error',
        '--silent',
        '--write-out',
        '%{http_code}',
        `${PkgPreflightUrl}/rpc/inspectLockfileDiff`,
        '-H',
        'content-type: application/json',
        '--data-binary',
        `@${requestPath}`,
      ],
      { encoding: 'utf8' }
    );
  } catch (error) {
    // Repeating a request that the service refuses, such as one with a too large lockfile, cannot succeed.
    if (/^4(?!08|29)\d\d$/u.test(error.stdout)) {
      console.error(
        `pkg-preflight refused the request with HTTP status ${error.stdout}${readReason(requestPath, responsePath)}.`
      );
      process.exit(1);
    }
    return { error };
  }
  return { response: fs.readFileSync(responsePath, 'utf8') };
}

function readReason(requestPath, responsePath) {
  try {
    const { data, message } = JSON.parse(fs.readFileSync(responsePath, 'utf8')).json;
    const { files } = JSON.parse(fs.readFileSync(requestPath, 'utf8')).json;
    const issues = (data?.issues ?? [])
      .slice(0, MaxReportedIssues)
      .map((issue) => `${[files[issue.path[1]]?.path, ...issue.path.slice(2)].join(' ')}: ${issue.message}`);
    // The reason quotes the lockfile. The escapes keep it from adding a command to the log: `::` is one at the start of a
    // line, and `##[` anywhere.
    return `: ${JSON.stringify([message, ...issues].join('; ')).replaceAll('##[', String.raw`##\u005b`)}`;
  } catch {
    return '';
  }
}

function readFileAt(revision, filePath) {
  try {
    return execFileSync('git', ['show', `${revision}:${filePath}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // A file that the revision does not have is normal.
    if (!/ (?:does not exist|exists on disk, but not) in /u.test(error.stderr)) console.error(error.message);
    return undefined;
  }
}

function readGitHubEvent() {
  if (!process.env.GITHUB_EVENT_PATH) {
    return undefined;
  }

  return JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
}
