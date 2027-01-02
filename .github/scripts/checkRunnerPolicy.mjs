import assert from 'node:assert/strict';
import fs from 'node:fs';

import { data, Evaluator, Lexer, Parser } from '@actions/expressions';

const app = 'agentic-workflows-dashboard[bot]';
const enabled = { run_attempt: '1', vars: { REPAIR_RUNNER: 'true' } };
const pullRequest = (title, login = app) => ({
  ...enabled,
  actor: login,
  event: { pull_request: { title, user: { login } } },
  event_name: 'pull_request',
});
const push = (message, actor = app, author = actor) => ({
  ...enabled,
  actor,
  event: { commits: [{ author: { name: author }, message }], head_commit: { author: { name: author }, message } },
  event_name: 'push',
  ref_name: 'main',
});
/** A push to the branch for releases, which delivers every commit since the last release. */
const release = (commits, actor = app) => ({
  ...push('', actor),
  event: {
    commits: commits.map(([message, name]) => ({ author: { name }, message })),
    head_commit: { author: { name: commits.at(-1)[1] }, message: commits.at(-1)[0] },
  },
  ref_name: 'release',
});
const high = 'fix(deps): resolve high vulnerabilities';
const deployment = 'fix: repair the failed deployment: retry the seed';
const low = 'fix(deps): resolve medium and low vulnerabilities';
const revert = 'revert: restore the dependencies before the last vulnerability repair';
const repairWorkflows = new Set(['deploy.yml', 'release.yml', 'semantic-pr.yml', 'test-rust.yml', 'test.yml']);
const repairRuns = {
  'a repair': pullRequest(high),
  'a repair that somebody else pushed to': { ...pullRequest(high), actor: 'somebody' },
  'a revert of a repair': pullRequest(revert),
  'a merged repair': push(`${high} (#1)`),
  'a merged revert': push(`${revert} (#2)`),
  'a release of a repair': release([[high, app]]),
  'a release of a revert that ends with other changes': release([
    [revert, app],
    ['feat: add a page', 'somebody'],
  ]),
  'a release of a repair that ends with other changes': release([
    [high, app],
    [low, app],
    ['feat: add a page', 'somebody'],
  ]),
  "an agent's repair": pullRequest(`${high}: pin zod to 4.6.6`),
  'a repair of a deployment': pullRequest(deployment),
  'a merged repair of a deployment': push(`${deployment} (#3)`),
};
const ordinaryRuns = {
  "another person's release": release([[high, app]], 'somebody'),
  "the App's release without a repair": release([
    ['chore(deps): update dependency zod', 'renovate[bot]'],
    ['fix: retry a busy service', app],
  ]),
  "the App's release of a medium or low repair": release([[low, app]]),
  "the App's release with its change of Renovate's settings": release([
    ['chore(deps): exclude zod 4.6.5 from Renovate', app],
  ]),
  "another author's change that the App merges": push('chore(deps): update dependency zod', app, 'renovate[bot]'),
  'a run that the App dispatches': { ...enabled, actor: app, event_name: 'workflow_dispatch', ref_name: 'main' },

  "another author's pull request": pullRequest(high, 'somebody'),
  "another person's push": push(high, 'somebody'),
  "the App's pull request without a repair": pullRequest('fix: upload scripts'),
  "the App's merge without a repair": push('fix: upload scripts (#1)'),
  "the App's change of Renovate's settings": pullRequest('chore(deps): exclude zod 4.6.5 from Renovate'),
  "the App's merged change of Renovate's settings": push('chore(deps): exclude zod 4.6.5 from Renovate (#1)'),
  'a medium or low repair': pullRequest(low),
  'a merged medium or low repair': push(`${low} (#1)`),
  'a re-run': { ...pullRequest(high), run_attempt: '2' },
  'a repair without the setting': { ...pullRequest(high), vars: {} },
  'a repair with the setting off': { ...pullRequest(high), vars: { REPAIR_RUNNER: 'false' } },
  'a public repository': { ...pullRequest(high), visibility: false },
};
/** Jobs that only other machines can run. `pre` runs on any machine. */
const unsuitableInputs = [
  '["self-hosted","macOS"]',
  '["self-hosted","Linux","ARM64"]',
  '["self-hosted","wb-ubuntu-1"]',
];
const unsuitableLabels = ['macOS', 'ARM64', 'wb-ubuntu-1'];

let checked = 0;
for (const file of fs.readdirSync('.github/workflows').filter((name) => name.endsWith('.yml'))) {
  const workflow = Bun.YAML.parse(fs.readFileSync(`.github/workflows/${file}`, 'utf8'));
  if (!workflow.on?.workflow_call) continue;
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (!job['runs-on']) continue;
    const expression = job['runs-on'];
    const defaults = Object.fromEntries(
      Object.entries(workflow.on.workflow_call.inputs ?? {}).map(([key, input]) => [
        key,
        input.default ?? (input.type === 'boolean' ? false : ''),
      ])
    );
    const evaluate = (visibility, inputs, { event, vars = {}, ...github } = {}) => {
      if (typeof expression !== 'string' || !expression.startsWith('${{')) return expression;
      const context = JSON.parse(
        JSON.stringify({
          github: { ...github, event: { ...event, repository: { default_branch: 'main', private: visibility } } },
          inputs: { ...defaults, ...inputs },
          vars,
        }),
        data.reviver
      );
      const parsed = new Parser(
        new Lexer(expression.slice(3, -2)).lex().tokens,
        ['github', 'inputs', 'vars'],
        []
      ).parse();
      return JSON.parse(JSON.stringify(new Evaluator(parsed, context).evaluate(), data.replacer));
    };
    for (const visibility of [true, undefined]) {
      for (const github_hosted_runner of [false, true]) {
        for (const runs_on of [
          '',
          '"ubuntu-22.04"',
          '"macos-latest"',
          '"windows-latest"',
          '["ubuntu-latest"]',
          '"self-hosted-ubuntu"',
          '["self-hosted-ubuntu"]',
          '["self-hosted","Linux","large"]',
        ]) {
          const labels = evaluate(visibility, { github_hosted_runner, runs_on });
          assert.ok([labels].flat().includes('self-hosted'), `${file}:${name} permits hosted runners with ${runs_on}`);
          checked++;
        }
      }
    }
    if (name === 'pre') {
      for (const ci_label of ['medium', 'large']) {
        for (const runs_on of ['', '["self-hosted","macOS","large"]']) {
          const inputs = { ci_label, runs_on };
          const message = `${file}:${name} depends on ${JSON.stringify(inputs)}`;
          assert.deepEqual(evaluate(true, inputs), ['self-hosted', 'small'], message);
          assert.equal(evaluate(false, inputs), 'ubuntu-latest', message);
        }
      }
    } else if ('runs_on' in defaults) {
      const labels = ['self-hosted', 'macOS', 'custom-pool'];
      assert.deepEqual(
        evaluate(true, { runs_on: JSON.stringify(labels) }),
        labels,
        `${file}:${name} loses private runner constraints`
      );
      assert.equal(
        evaluate(false, { runs_on: '"macos-latest"' }),
        'macos-latest',
        `${file}:${name} loses public overrides`
      );
    }
    if (repairWorkflows.has(file)) {
      for (const [description, { visibility = true, ...context }] of Object.entries(ordinaryRuns)) {
        const message = `${file}:${name} sends ${description} to the runners for repairs`;
        assert.notEqual(evaluate(visibility, {}, context), 'repair', message);
      }
      for (const runs_on of name !== 'pre' && 'runs_on' in defaults ? unsuitableInputs : []) {
        assert.deepEqual(evaluate(true, { runs_on }, pullRequest(high)), JSON.parse(runs_on), `${file}:${name}`);
      }
      for (const ci_label of name !== 'pre' && 'ci_label' in defaults ? unsuitableLabels : []) {
        const labels = evaluate(true, { ci_label }, pullRequest(high));
        assert.ok(labels.includes(ci_label) && labels !== 'repair', `${file}:${name} ignores the label ${ci_label}`);
      }
      if ('cpu_arch' in defaults) {
        const labels = evaluate(true, { cpu_arch: 'ARM64' }, pullRequest(high));
        assert.deepEqual(labels, ['self-hosted', defaults.ci_label, 'ARM64'], `${file}:${name} ignores cpu_arch`);
      }
      for (const [description, context] of Object.entries(repairRuns)) {
        if (file === 'semantic-pr.yml' && context.event_name !== 'pull_request') continue;
        for (const runs_on of ['', '["self-hosted","Linux","X64","large"]']) {
          const message = `${file}:${name} does not send ${description} to the runners for repairs`;
          assert.equal(evaluate(true, { runs_on }, context), 'repair', message);
        }
      }
    }
    const publicLabels = evaluate(false, {});
    if (file !== 'sync.yml')
      assert.ok(
        ![publicLabels].flat().includes('self-hosted'),
        `${file}:${name} routes public defaults to self-hosted`
      );
  }
}
assert.ok(checked > 0, 'No reusable runner expressions checked');
console.log(`Checked ${checked} private runner selections across the reusable workflows.`);
