import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const ACTION_DIR = path.resolve('.github/actions/check-deploy-health');
const ACTION_ENTRYPOINT = path.join(ACTION_DIR, 'index.mjs');
const SAMPLE_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

await verifyWorkflowAndDiscordExpressions();
await verifyImmediateApiPingLock();
await verifyApiOnlyRootFallbackLock();
await verifyHtmlOnApiPingSkipsToRootJsonVersion();
await verifyRollingDeployLocksVersionEndpoint();
await verifyRollingDeployGatewayAndHtmlNeverFalsePass();
await verifyVersionlessResponsesFail();
await verifyMissingAndInvalidServerUrlHandling();
await verifyExplicitPathUrlNormalizationAndShaMatching();
await verifyTimeoutAbortsRemainingCandidates();
await verifyDeadlineBoundsInFlightAndSubsequentCandidates();

console.log('Checked post-deploy health probing, version locking, and Discord URL formatting.');

async function verifyWorkflowAndDiscordExpressions() {
  const workflow = Bun.YAML.parse(await fs.readFile('.github/workflows/deploy.yml', 'utf8'));
  const { inputs } = workflow.on.workflow_call;
  assert.ok(inputs.health_check_path && inputs.health_check_version && inputs.server_url);

  const step = workflow.jobs.deploy.steps.find((entry) => entry.name === 'Check health of deployed server');
  assert.ok(step, 'Missing Check health of deployed server step in deploy.yml');
  assert.equal(step.uses, 'WillBooster/reusable-workflows/.github/actions/check-deploy-health@main');

  assert.equal(Boolean(evaluateExpression(step.if, { inputs: { server_url: '', health_check_path: '' } })), false);
  assert.equal(
    Boolean(evaluateExpression(step.if, { inputs: { server_url: 'https://example.com', health_check_path: '' } })),
    true
  );
  assert.equal(
    Boolean(evaluateExpression(step.if, { inputs: { server_url: '', health_check_path: '/health' } })),
    true
  );

  const action = Bun.YAML.parse(await fs.readFile(path.join(ACTION_DIR, 'action.yml'), 'utf8'));
  const actionStep = action.runs.steps[0];
  const inputsContext = {
    inputs: {
      'health-check-path': evaluateExpression(step.with['health-check-path'], {
        inputs: { health_check_path: '/health' },
      }),
      'server-url': evaluateExpression(step.with['server-url'], { inputs: { server_url: 'https://example.com' } }),
    },
  };
  assert.equal(evaluateExpression(actionStep.env.HEALTH_CHECK_PATH, inputsContext), '/health');
  assert.equal(evaluateExpression(actionStep.env.SERVER_URL, inputsContext), 'https://example.com');

  const discordSteps = workflow.jobs.deploy.steps.filter((entry) => entry.env?.CONTENT_JSON);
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
      requests.push({ url: req.url, cacheControl: req.headers['cache-control'] });
      sendJson(res, 200, { status: 'ok', version: 'v1.2.3' });
    },
    async (origin) => {
      const result = await runActionStep({ SERVER_URL: origin, WB_VERSION: 'v1.2.3' });
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /Health check passed on attempt 1: .+\/api\/ping \(version: v1\.2\.3\)/u);
      assert.deepEqual(requests, [{ url: '/api/ping', cacheControl: 'no-cache' }]);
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
        sendJson(res, 200, { status: 'ok', version: pingCalls === 1 ? 'v1.0.0' : 'v1.0.1' });
        return;
      }
      sendJson(res, 200, { status: 'ok', version: 'v1.0.1' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.1' }, [
        '--retry-delay-ms=10',
        '--poll-timeout-ms=1000',
      ]);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(paths, ['/api/ping', '/api/ping']);
      assert.match(result.output, /Expected version v1\.0\.1, but got "v1\.0\.0"/u);
      assert.match(result.output, /Health check passed on attempt 2: .+\/api\/ping \(version: v1\.0\.1\)/u);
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
  await withServer(
    (req, res) => {
      if (req.url === '/api/ping') sendJson(res, 200, { status: 'ok', version: '   ' });
      else sendHtml(res, 200, '<html>static site</html>');
    },
    async (origin) => {
      const rejected = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.0' }, [
        '--retry-delay-ms=100',
        '--poll-timeout-ms=500',
      ]);
      assert.equal(rejected.code, 1, rejected.output);
      assert.match(
        rejected.output,
        /::error::Health check failed after \d+ attempts \(.+HTTP 200 without JSON version\)/u
      );
    }
  );
}

async function verifyMissingAndInvalidServerUrlHandling() {
  const missingUrl = await runActionStep({ HEALTH_CHECK_PATH: '/api/ping', SERVER_URL: '  ' });
  assert.equal(missingUrl.code, 1, missingUrl.output);
  assert.match(missingUrl.output, /::error::server_url is required/u);

  const badScheme = await runActionStep({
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
      const stripped = await runActionStep({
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
        const timer = setTimeout(() => sendText(res, 404, 'Late Not Found'), 800);
        req.socket.on('close', () => clearTimeout(timer));
        return;
      }
      sendJson(res, 200, { version: 'v1.0.0' });
    },
    async (origin) => {
      const result = await runHealthCheck({ SERVER_URL: origin, WB_VERSION: 'v1.0.0' }, ['--poll-timeout-ms=450']);
      assert.equal(result.code, 1, result.output);
      assert.ok(
        paths.every((urlPath) => urlPath === '/api/ping'),
        `Expected / never to be probed past deadline, got ${JSON.stringify(paths)}`
      );
      assert.match(result.output, /::error::Health check failed after \d+ attempts/u);
    }
  );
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runActionStep(envOverrides) {
  const action = Bun.YAML.parse(await fs.readFile(path.join(ACTION_DIR, 'action.yml'), 'utf8'));
  return spawnCommand('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', action.runs.steps[0].run], {
    GITHUB_ACTION_PATH: ACTION_DIR,
    ...envOverrides,
  });
}

function runHealthCheck(envOverrides, extraArgs = []) {
  return spawnCommand('node', [ACTION_ENTRYPOINT, ...extraArgs], envOverrides);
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
