import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const SAMPLE_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const ISOLATED_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_CONFIG_COUNT: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const DEPLOY_WORKFLOW = Bun.YAML.parse(await fs.readFile('.github/workflows/deploy.yml', 'utf8'));
const SET_ENV_STEP = DEPLOY_WORKFLOW.jobs.deploy.steps.find((entry) => entry.name === 'Set environment variables');
const HEALTH_CHECK_STEP = DEPLOY_WORKFLOW.jobs.deploy.steps.find(
  (entry) => entry.name === 'Check health of deployed server'
);

await verifyWorkflowAndDiscordExpressions();
await verifyImmediateApiPingLock();
await verifyApiOnlyRootFallbackLock();
await verifyHtmlOnApiPingSkipsToRootJsonVersion();
await verifyRollingDeployLocksVersionEndpoint();
await verifyRollingDeployGatewayAndHtmlNeverFalsePass();
await verifyVersionlessResponsesFail();
await verifyMissingAndInvalidServerUrlHandling();
await verifyExplicitPathUrlNormalizationAndShaMatching();
await verifyCheckedOutBranchShaOverridesEventGithubSha();
await verifyTimeoutAbortsRemainingCandidates();
await verifyDeadlineBoundsInFlightAndSubsequentCandidates();
await verifyRedirectOriginValidationAndNetworkCause();

console.log('Checked post-deploy health probing, version locking, and Discord URL formatting.');

async function verifyWorkflowAndDiscordExpressions() {
  const { inputs } = DEPLOY_WORKFLOW.on.workflow_call;
  assert.ok(inputs.health_check_path && inputs.health_check_version && inputs.server_url);

  assert.ok(SET_ENV_STEP?.run, 'Missing Set environment variables step in deploy.yml');
  assert.ok(HEALTH_CHECK_STEP?.run, 'Missing inline Check health of deployed server step in deploy.yml');
  assert.equal(HEALTH_CHECK_STEP.uses, undefined);

  assert.equal(
    Boolean(evaluateExpression(HEALTH_CHECK_STEP.if, { inputs: { server_url: '', health_check_path: '' } })),
    false
  );
  assert.equal(
    Boolean(
      evaluateExpression(HEALTH_CHECK_STEP.if, { inputs: { server_url: 'https://example.com', health_check_path: '' } })
    ),
    true
  );
  assert.equal(
    Boolean(evaluateExpression(HEALTH_CHECK_STEP.if, { inputs: { server_url: '', health_check_path: '/health' } })),
    true
  );

  assert.equal(
    evaluateExpression(HEALTH_CHECK_STEP.env.HEALTH_CHECK_PATH, { inputs: { health_check_path: '/health' } }),
    '/health'
  );
  assert.equal(
    evaluateExpression(HEALTH_CHECK_STEP.env.SERVER_URL, { inputs: { server_url: 'https://example.com' } }),
    'https://example.com'
  );

  const discordSteps = DEPLOY_WORKFLOW.jobs.deploy.steps.filter((entry) => entry.env?.CONTENT_JSON);
  assert.equal(discordSteps.length, 3);
  const baseDiscordEnv = {
    COMMIT_LINK: '[v1.0.0](https://github.com/owner/repo/commits/v1.0.0)',
    REPO_LINK: '[repo](https://github.com/owner/repo)',
    WORKFLOW_URL: 'https://github.com/owner/repo/actions/runs/1',
  };

  const renderDiscord = (server_url) =>
    discordSteps.map((discordStep) =>
      JSON.parse(
        evaluateExpression(discordStep.env.CONTENT_JSON, {
          env: baseDiscordEnv,
          inputs: { environment: 'staging', failure_mention_on_discord: '@ops', server_url },
        })
      )
    );
  assert.deepEqual(renderDiscord('https://app.example.com'), [
    '@ops [repo](https://github.com/owner/repo) のstaging環境 (https://app.example.com) を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しようとして、[失敗](https://github.com/owner/repo/actions/runs/1)しました！！！',
    '[repo](https://github.com/owner/repo) のstaging環境 (https://app.example.com) を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しました。',
    '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!<br>[repo](https://github.com/owner/repo) の本番環境 (https://app.example.com) を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しました。<br>!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
  ]);
  assert.deepEqual(renderDiscord(''), [
    '@ops [repo](https://github.com/owner/repo) のstaging環境を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しようとして、[失敗](https://github.com/owner/repo/actions/runs/1)しました！！！',
    '[repo](https://github.com/owner/repo) のstaging環境を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しました。',
    '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!<br>[repo](https://github.com/owner/repo) の本番環境を [v1.0.0](https://github.com/owner/repo/commits/v1.0.0) に更新しました。<br>!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
  ]);
}

async function verifyImmediateApiPingLock() {
  const requests = [];
  await withServer(
    (req, res) => {
      requests.push({
        url: req.url,
        cacheControl: req.headers['cache-control'],
        connection: req.headers.connection,
      });
      sendJson(res, 200, { status: 'ok', version: 'v1.2.3' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.2.3' });
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /Health check passed on attempt 1: .+\/api\/ping \(version: v1\.2\.3\)/u);
      assert.deepEqual(requests, [{ url: '/api/ping', cacheControl: 'no-cache', connection: 'close' }]);
    }
  );
}

async function verifyApiOnlyRootFallbackLock() {
  const paths = [];
  await withServer(
    (req, res) => {
      paths.push(req.url);
      if (req.url === '/') sendJson(res, 200, { status: 'ok', version: 'v2.0.0' });
      else sendText(res, 404, 'Not Found');
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v2.0.0' });
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(paths, ['/api/ping', '/']);
      assert.match(result.output, /Health check passed on attempt 1: .+\/ \(version: v2\.0\.0\)/u);
    }
  );
}

async function verifyHtmlOnApiPingSkipsToRootJsonVersion() {
  const paths = [];
  await withServer(
    (req, res) => {
      paths.push(req.url);
      if (req.url === '/') sendJson(res, 200, { version: 'v3.1.0' });
      else sendHtml(res, 200, '<!doctype html><html><body>fallback</body></html>');
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v3.1.0' });
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(paths, ['/api/ping', '/']);
      assert.match(result.output, /Health check passed on attempt 1: .+\/ \(version: v3\.1\.0\)/u);
    }
  );
}

async function verifyRollingDeployLocksVersionEndpoint() {
  const paths = [];
  let pingCalls = 0;
  await withServer(
    (req, res) => {
      paths.push(req.url);
      if (req.url === '/api/ping') {
        pingCalls += 1;
        if (pingCalls === 1) sendJson(res, 200, { status: 'ok', version: 'v1.0.0' });
        else if (pingCalls <= 3) sendText(res, 404, 'Restarting');
        else sendJson(res, 200, { status: 'ok', version: 'v1.0.1' });
        return;
      }
      sendJson(res, 200, { status: 'ok', version: 'v1.0.1' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.1' }, [
        '--retry-delay-ms=10',
        '--poll-timeout-ms=1500',
      ]);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(paths, ['/api/ping', '/api/ping', '/api/ping', '/api/ping']);
      assert.match(result.output, /Expected version v1\.0\.1, but got "v1\.0\.0"/u);
      assert.match(result.output, /Health check passed on attempt 4: .+\/api\/ping \(version: v1\.0\.1\)/u);
    }
  );
}

async function verifyRollingDeployGatewayAndHtmlNeverFalsePass() {
  for (const [firstStatus, expectedPaths] of [
    [502, ['/api/ping', '/api/ping']],
    [404, ['/api/ping', '/', '/api/ping']],
  ]) {
    const observedPaths = [];
    let pingCalls = 0;
    await withServer(
      (req, res) => {
        observedPaths.push(req.url);
        if (req.url === '/api/ping') {
          pingCalls += 1;
          if (pingCalls === 1) sendText(res, firstStatus, 'Not ready');
          else sendJson(res, 200, { version: 'v1.0.1' });
          return;
        }
        sendHtml(res, 200, '<html>cached shell</html>');
      },
      async (origin) => {
        const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.1' }, [
          '--retry-delay-ms=10',
          '--poll-timeout-ms=1000',
        ]);
        assert.equal(result.code, 0, result.output);
        assert.deepEqual(observedPaths, expectedPaths);
        assert.match(result.output, /Health check passed on attempt 2: .+\/api\/ping \(version: v1\.0\.1\)/u);
      }
    );
  }
}

async function verifyVersionlessResponsesFail() {
  const paths = [];
  await withServer(
    (req, res) => {
      paths.push(req.url);
      if (req.url === '/api/ping') sendJson(res, 200, { status: 'ok', version: '   ' });
      else sendHtml(res, 200, '<html>static site</html>');
    },
    async (origin) => {
      const rejected = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.0' }, [
        '--retry-delay-ms=600',
        '--poll-timeout-ms=500',
      ]);
      assert.equal(rejected.code, 1, rejected.output);
      assert.deepEqual(paths.slice(0, 2), ['/api/ping', '/']);
      assert.match(rejected.output, /HTTP 200 without JSON version/u);
      assert.match(rejected.output, /::error::Health check failed after \d+ attempts/u);
    }
  );

  await withServer(
    (req, res) => {
      if (req.url === '/api/ping') sendText(res, 500, 'Database Error');
      else sendHtml(res, 200, '<html>app shell</html>');
    },
    async (origin) => {
      const failed = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.0' }, [
        '--retry-delay-ms=600',
        '--poll-timeout-ms=500',
      ]);
      assert.equal(failed.code, 1, failed.output);
      assert.match(failed.output, /\/api\/ping -> HTTP 500; .+\/ -> HTTP 200 without JSON version/u);
    }
  );
}

async function verifyMissingAndInvalidServerUrlHandling() {
  const missingUrl = await runHealthCheck({ HEALTH_CHECK_PATH: '/api/ping', SERVER_URL: '  ' });
  assert.equal(missingUrl.code, 1, missingUrl.output);
  assert.match(missingUrl.output, /::error::server_url is required/u);

  const badScheme = await runHealthCheck({
    HEALTH_CHECK_PATH: '',
    SERVER_URL: 'ftp://example.com/?key=secret-token',
  });
  assert.equal(badScheme.code, 1, badScheme.output);
  assert.match(badScheme.output, /::error::server_url must be a valid http or https URL/u);
  assert.doesNotMatch(badScheme.output, /secret-token/u);
}

async function verifyExplicitPathUrlNormalizationAndShaMatching() {
  const requestedUrls = [];
  await withServer(
    (req, res) => {
      requestedUrls.push(req.url);
      if (req.url === '/health') sendJson(res, 200, { version: 'abcdef1' });
      else if (req.url === '/describe') sendJson(res, 200, { version: 'v2.4.0-3-gabcdef1' });
      else sendJson(res, 200, { version: '1111111' });
    },
    async (origin) => {
      const stripped = await runHealthCheck({
        SERVER_URL: `${origin}///?key=secret-value#section`,
        HEALTH_CHECK_PATH: '/health',
        WB_VERSION: 'v2.4.0',
        GITHUB_SHA: SAMPLE_SHA,
      });
      assert.equal(stripped.code, 0, stripped.output);
      assert.deepEqual(requestedUrls, ['/health']);
      assert.doesNotMatch(stripped.output, /secret-value/u);
      assert.match(stripped.output, /Health check passed on attempt 1: .+\/health \(version: abcdef1\)/u);

      const gitDescribe = await runHealthCheck({
        SERVER_URL: origin,
        HEALTH_CHECK_PATH: 'describe',
        WB_VERSION: 'v2.4.0',
        GITHUB_SHA: SAMPLE_SHA,
      });
      assert.equal(gitDescribe.code, 0, gitDescribe.output);

      const wrongSha = await runHealthCheck(
        {
          SERVER_URL: origin,
          HEALTH_CHECK_PATH: '/wrong',
          WB_VERSION: 'v2.4.0',
          GITHUB_SHA: SAMPLE_SHA,
        },
        ['--retry-delay-ms=100', '--poll-timeout-ms=500']
      );
      assert.equal(wrongSha.code, 1, wrongSha.output);
      assert.match(wrongSha.output, /Expected version v2\.4\.0, but got "1111111"/u);
    }
  );
}

async function verifyCheckedOutBranchShaOverridesEventGithubSha() {
  await fs.mkdir('.tmp', { recursive: true });
  const tempDir = await fs.mkdtemp(path.resolve('.tmp/deploy-health-sha-'));
  try {
    const git = (...args) => {
      const res = spawnSync('git', args, { cwd: tempDir, encoding: 'utf8', env: ISOLATED_GIT_ENV });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '--message', 'release');
    git('tag', 'v2.0.0');
    const deployedSha = git('rev-parse', 'HEAD');
    git('commit', '--quiet', '--allow-empty', '--message', 'event');
    const eventSha = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', 'v2.0.0');

    const githubEnvFile = path.join(tempDir, 'github_env');
    await fs.writeFile(githubEnvFile, '');
    const setEnvRes = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', SET_ENV_STEP.run], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...ISOLATED_GIT_ENV, GITHUB_ENV: githubEnvFile },
    });
    assert.equal(setEnvRes.status, 0, setEnvRes.stderr);
    const exportedEnv = Object.fromEntries(
      (await fs.readFile(githubEnvFile, 'utf8'))
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line) => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
    assert.equal(exportedEnv.WB_COMMIT_SHA, deployedSha);

    await withServer(
      (req, res) => sendJson(res, 200, { version: (req.url === '/event' ? eventSha : deployedSha).slice(0, 7) }),
      async (origin) => {
        const sharedEnv = {
          SERVER_URL: origin,
          WB_VERSION: exportedEnv.WB_VERSION,
          WB_COMMIT_SHA: exportedEnv.WB_COMMIT_SHA,
          GITHUB_SHA: eventSha,
        };
        const stale = await runHealthCheck({ ...sharedEnv, HEALTH_CHECK_PATH: '/event' }, [
          '--retry-delay-ms=600',
          '--poll-timeout-ms=500',
        ]);
        assert.equal(stale.code, 1, stale.output);
        const current = await runHealthCheck({ ...sharedEnv, HEALTH_CHECK_PATH: '/deployed' });
        assert.equal(current.code, 0, current.output);
      }
    );
  } finally {
    await fs.rm(tempDir, { force: true, recursive: true });
  }
}

async function verifyTimeoutAbortsRemainingCandidates() {
  const paths = [];
  let serverHits = 0;
  await withServer(
    (req, res) => {
      paths.push(req.url);
      serverHits += 1;
      if (serverHits === 1) {
        req.socket.on('close', () => res.destroy());
        return;
      }
      sendJson(res, 200, { version: 'v4.0.0' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v4.0.0' }, [
        '--request-timeout-ms=600',
        '--retry-delay-ms=10',
        '--poll-timeout-ms=5000',
      ]);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(paths, ['/api/ping', '/api/ping']);
      assert.match(result.output, /aborted due to timeout/u);
      assert.match(result.output, /Retrying in 0\.01 seconds\.\.\./u);
      assert.match(result.output, /Health check passed on attempt \d+: .+\/api\/ping \(version: v4\.0\.0\)/u);
    }
  );
}

async function verifyDeadlineBoundsInFlightAndSubsequentCandidates() {
  const paths = [];
  await withServer(
    (req, res) => {
      paths.push(req.url);
      if (req.url === '/api/ping') {
        const timer = setTimeout(() => sendText(res, 404, 'Late Not Found'), 1500);
        req.socket.on('close', () => clearTimeout(timer));
        return;
      }
      sendJson(res, 200, { version: 'v1.0.0' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.0' }, ['--poll-timeout-ms=500']);
      assert.equal(result.code, 1, result.output);
      assert.deepEqual(paths, ['/api/ping']);
      assert.match(result.output, /aborted due to timeout/u);
      assert.match(result.output, /::error::Health check failed after 1 attempts/u);
    }
  );
}

async function verifyRedirectOriginValidationAndNetworkCause() {
  const otherHits = [];
  await withServer(
    (req, res) => {
      otherHits.push(req.url);
      sendJson(res, 200, { version: 'v1.2.3' });
    },
    async (otherOrigin) => {
      await withServer(
        (req, res) => {
          if (req.url === '/api/ping') {
            res.writeHead(302, { location: `${otherOrigin}/health` }).end();
          } else if (req.url === '/same-origin') {
            res.writeHead(302, { location: '/target' }).end();
          } else if (req.url === '/target') {
            sendJson(res, 200, { version: 'v1.2.3' });
          } else {
            sendText(res, 404, 'Not Found');
          }
        },
        async (deployedOrigin) => {
          const crossOrigin = await runHealthCheck({ SERVER_URL: deployedOrigin, WB_VERSION: 'v1.2.3' }, [
            '--retry-delay-ms=600',
            '--poll-timeout-ms=500',
          ]);
          assert.equal(crossOrigin.code, 1, crossOrigin.output);
          assert.deepEqual(otherHits, []);

          const sameOrigin = await runHealthCheck({
            SERVER_URL: deployedOrigin,
            HEALTH_CHECK_PATH: '/same-origin',
            WB_VERSION: 'v1.2.3',
          });
          assert.equal(sameOrigin.code, 0, sameOrigin.output);
        }
      );
    }
  );

  let unusedPort;
  await withServer(
    (_req, res) => res.end(),
    (origin) => {
      unusedPort = new URL(origin).port;
    }
  );
  const refused = await runHealthCheck({ SERVER_URL: `http://127.0.0.1:${unusedPort}`, WB_VERSION: 'v1.0.0' }, [
    '--retry-delay-ms=600',
    '--poll-timeout-ms=500',
  ]);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /ECONNREFUSED/u);
}

function evaluateExpression(rawExpression, rawContext) {
  const inner = rawExpression
    .trim()
    .replace(/^\$\{\{\s*/u, '')
    .replace(/\s*\}\}$/u, '');
  const context = JSON.parse(JSON.stringify(rawContext), data.reviver);
  const { tokens } = new Lexer(inner).lex();
  const parsed = new Parser(tokens, Object.keys(rawContext), []).parse();
  return JSON.parse(JSON.stringify(new Evaluator(parsed, context).evaluate(), data.replacer));
}

async function withServer(handler, callback) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function runHealthCheck(envOverrides, extraArgs = []) {
  return spawnCommand(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', HEALTH_CHECK_STEP.run, '_', ...extraArgs],
    envOverrides
  );
}

function spawnCommand(command, args, envOverrides) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_SHA: '',
        HEALTH_CHECK_PATH: '',
        SERVER_URL: '',
        WB_COMMIT_SHA: '',
        WB_VERSION: '',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}
