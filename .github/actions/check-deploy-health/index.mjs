import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_CANDIDATE_PATHS = ['/api/ping', '/'];
const DEFAULT_POLL_TIMEOUT_MS = 300_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const COMMIT_HASH_PATTERN = /^(?:.*-g)?(?<hash>[0-9a-fA-F]{7,40})$/u;
const GATEWAY_RESTART_STATUSES = new Set([502, 503, 504]);

process.exitCode = await main();

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const resolution = resolveConfig(process.env);
  if (resolution.kind === 'error') {
    console.log(`::error::${resolution.message}`);
    return 1;
  }
  return pollDeploymentHealth(resolution.config, options);
}

function parseOptions(args) {
  const options = {
    pollTimeoutMs: DEFAULT_POLL_TIMEOUT_MS,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  };
  for (const arg of args) {
    if (arg.startsWith('--poll-timeout-ms=')) {
      options.pollTimeoutMs = parsePositiveMs(arg);
    } else if (arg.startsWith('--retry-delay-ms=')) {
      options.retryDelayMs = parseNonNegativeMs(arg);
    } else if (arg.startsWith('--request-timeout-ms=')) {
      options.requestTimeoutMs = parsePositiveMs(arg);
    }
  }
  return options;
}

function parsePositiveMs(arg) {
  const value = Number(arg.split('=')[1]);
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Expected positive number in ${arg}`);
  return value;
}

function parseNonNegativeMs(arg) {
  const value = Number(arg.split('=')[1]);
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`Expected non-negative number in ${arg}`);
  return value;
}

function resolveConfig(env) {
  const serverUrl = (env.SERVER_URL ?? '').trim();
  if (!serverUrl) return { kind: 'error', message: 'server_url is required' };
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl) return { kind: 'error', message: 'server_url must be a valid http or https URL' };
  const healthCheckPath = (env.HEALTH_CHECK_PATH ?? '').trim();
  const candidatePaths = healthCheckPath ? [healthCheckPath] : DEFAULT_CANDIDATE_PATHS;
  return {
    kind: 'ok',
    config: {
      candidateUrls: candidatePaths.map((candidatePath) => `${baseUrl}/${candidatePath.replace(/^\/+/u, '')}`),
      githubSha: (env.GITHUB_SHA ?? '').trim(),
      wbVersion: (env.WB_VERSION ?? '').trim(),
    },
  };
}

function normalizeBaseUrl(serverUrl) {
  const baseUrl = serverUrl.replace(/[?#].*$/u, '').replace(/\/+$/u, '');
  try {
    const parsed = new URL(baseUrl);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host) return baseUrl;
  } catch {}
  return undefined;
}

async function pollDeploymentHealth(config, options) {
  const deadline = Date.now() + options.pollTimeoutMs;
  let lockedUrl;
  let attempt = 0;
  let lastDiagnostic = 'poll deadline exceeded';
  while (Date.now() < deadline) {
    attempt += 1;
    const outcome = await probeAttempt(
      lockedUrl ? [lockedUrl] : config.candidateUrls,
      lockedUrl,
      config,
      options,
      deadline
    );
    lockedUrl = outcome.lockedUrl;
    lastDiagnostic = outcome.lastDiagnostic;
    if (outcome.passedMessage) {
      console.log(`Health check passed on attempt ${attempt}: ${outcome.passedMessage}`);
      return 0;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const sleepMs = Math.min(options.retryDelayMs, remainingMs);
    const retrySeconds = Number((sleepMs / 1000).toFixed(3));
    console.log(`Health check attempt ${attempt} failed (${lastDiagnostic}). Retrying in ${retrySeconds} seconds...`);
    await sleep(sleepMs);
  }
  console.log(`::error::Health check failed after ${attempt} attempts (${lastDiagnostic})`);
  return 1;
}

async function probeAttempt(urlsToProbe, initialLockedUrl, config, options, deadline) {
  let lockedUrl = initialLockedUrl;
  let lastDiagnostic = 'poll deadline exceeded';
  for (const url of urlsToProbe) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const result = await probeSingleUrl(url, config, Math.min(options.requestTimeoutMs, remainingMs), deadline);
    lastDiagnostic = result.diagnostic;
    if (result.kind === 'passed') {
      return { lockedUrl: url, lastDiagnostic, passedMessage: `${url} (version: ${result.version})` };
    }
    if (result.kind === 'version_mismatch') {
      lockedUrl = url;
      break;
    }
    if (result.abortAttempt) break;
  }
  return { lockedUrl, lastDiagnostic };
}

async function probeSingleUrl(url, config, timeoutMs, deadline) {
  let res;
  let body;
  try {
    res = await fetch(url, {
      headers: { 'cache-control': 'no-cache', connection: 'close' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) body = await res.text();
    else await res.body?.cancel().catch(() => {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'failed', abortAttempt: true, diagnostic: `${url} -> ${message}` };
  }
  if (Date.now() > deadline) {
    return { kind: 'failed', abortAttempt: true, diagnostic: `${url} -> poll deadline exceeded` };
  }
  if (!res.ok) {
    return {
      kind: 'failed',
      abortAttempt: GATEWAY_RESTART_STATUSES.has(res.status),
      diagnostic: `${url} -> HTTP ${res.status}`,
    };
  }
  const version = extractJsonVersion(body);
  if (version === undefined) {
    return { kind: 'failed', abortAttempt: false, diagnostic: `${url} -> HTTP ${res.status} without JSON version` };
  }
  if (matchesDeployedVersion(version, config.wbVersion, config.githubSha)) {
    return { kind: 'passed', version: version.trim(), diagnostic: '' };
  }
  const expected = config.wbVersion || config.githubSha || 'unknown';
  return {
    kind: 'version_mismatch',
    diagnostic: `Expected version ${expected}, but got ${JSON.stringify(version)} from ${url}`,
  };
}

function extractJsonVersion(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.version === 'string') {
      if (parsed.version.trim().length > 0) return parsed.version;
    }
  } catch {}
  return undefined;
}

function matchesDeployedVersion(rawVersion, wbVersion, githubSha) {
  const version = rawVersion.trim();
  if (!version) return false;
  if (wbVersion && version === wbVersion) return true;
  const hash = COMMIT_HASH_PATTERN.exec(version)?.groups?.hash?.toLowerCase();
  return Boolean(hash && githubSha && githubSha.toLowerCase().startsWith(hash));
}
