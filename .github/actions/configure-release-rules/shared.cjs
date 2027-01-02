const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');

const MAX_BUFFER = 256 * 1024 * 1024;
const MANIFEST_FILE = 'package.json';
const RELEASERC_FILE = '.releaserc.json';
const BUN_LOCK = 'bun.lock';
const YARN_LOCK = 'yarn.lock';
const CARGO_TOML = 'Cargo.toml';
const CARGO_LOCK = 'Cargo.lock';
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|examples|bench|benchmarks)\//u;

module.exports = {
  BUN_LOCK,
  CARGO_LOCK,
  CARGO_TOML,
  MANIFEST_FILE,
  RELEASERC_FILE,
  TEST_PATH_RE,
  YARN_LOCK,
  allManifestDeps,
  evalInBun,
  expandBuildText,
  gitChangedFiles,
  gitShow,
  isNamedFile,
  listPackageTrackedFiles,
  manifestPathOf,
  parseJson,
  parseJsonc,
  parseRcOrYaml,
  parseToml,
  parseYaml,
  publishedDeps,
  readAt,
  readJson,
  readText,
  runMust,
  sha256,
  stableStringify,
  writeJson,
};

function expandBuildText(state, dir, headPkg) {
  const scripts = { ...(dir === '.' ? {} : state.manifest.scripts), ...headPkg.scripts };
  const queue = ['prebuild', 'build', 'postbuild'].filter((key) => typeof scripts[key] === 'string');
  const seenScripts = new Set();
  const seenFiles = new Set();
  const chunks = [];
  while (queue.length > 0) {
    const key = queue.shift();
    if (seenScripts.has(key)) continue;
    seenScripts.add(key);
    const cmd = scripts[key];
    chunks.push(cmd);
    enqueueReferencedScripts(scripts, cmd, seenScripts, queue);
    collectReferencedFiles(state.tracked, dir, cmd, seenFiles, chunks);
  }
  return chunks.join('\n');
}

function enqueueReferencedScripts(scripts, cmd, seenScripts, queue) {
  for (const name of Object.keys(scripts)) {
    if (seenScripts.has(name)) continue;
    const tokens = [`run ${name}`, `run "${name}"`, `run '${name}'`, `yarn ${name}`];
    if (tokens.some((token) => matchesScriptToken(cmd, token))) queue.push(name);
  }
}

function matchesScriptToken(cmd, token) {
  const idx = cmd.indexOf(token);
  if (idx < 0) return false;
  const next = cmd[idx + token.length];
  return !next || /[\s"';&|)]/u.test(next);
}

function collectReferencedFiles(tracked, dir, cmd, seenFiles, chunks) {
  for (const file of tracked) {
    if (seenFiles.has(file) || file.endsWith(MANIFEST_FILE) || file.endsWith('.lock')) continue;
    const rel = dir !== '.' && file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : file;
    if (cmd.includes(file) || cmd.includes(rel)) {
      seenFiles.add(file);
      chunks.push(readText(file));
    }
  }
}

function listPackageTrackedFiles(tracked, dir) {
  const prefix = dir === '.' ? '' : `${dir}/`;
  return tracked
    .filter((file) => dir === '.' || file.startsWith(prefix))
    .map((file) => [file, file.slice(prefix.length)]);
}

function readAt(state, ref, file, parse = parseJson) {
  const key = `${ref}:${file}`;
  if (!state.cache.has(key)) {
    const raw = ref === 'HEAD' ? (fs.existsSync(file) ? readText(file) : undefined) : gitShow(ref, file, true);
    state.cache.set(key, raw ? parse(raw) : undefined);
  }
  return state.cache.get(key);
}

function parseRcOrYaml(text) {
  const cleaned = stripBom(text);
  if (!cleaned.trim()) return {};
  try {
    return parseJson(cleaned);
  } catch {
    return parseYaml(cleaned) ?? {};
  }
}

function parseJsonc(text) {
  return parseViaBunOrFallback('JSONC', 'node', ['-e', 'process.exit(1)'], text);
}

function parseToml(text) {
  return parseViaBunOrFallback(
    'TOML',
    'python3',
    [
      '-c',
      'import json,sys\ntry:\n import tomllib as t;d=t.load(sys.stdin.buffer)\nexcept ImportError:\n try:\n  import tomli as t;d=t.load(sys.stdin.buffer)\n except ImportError:\n  import toml as t;d=t.loads(sys.stdin.read())\nsys.stdout.write(json.dumps(d,default=str))',
    ],
    text
  );
}

function parseYaml(text) {
  return parseViaBunOrFallback(
    'YAML',
    'ruby',
    ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))'],
    text
  );
}

function parseViaBunOrFallback(kind, fallbackCmd, fallbackArgs, text) {
  const cleaned = stripBom(text);
  if (globalThis.Bun?.[kind]) return Bun[kind].parse(cleaned);
  const res = evalInBun(`Bun.${kind}.parse(d)`, cleaned);
  return JSON.parse(res.status === 0 ? res.stdout : runMust(fallbackCmd, fallbackArgs, cleaned));
}

function evalInBun(expr, input) {
  const code = `const d=require("node:fs").readFileSync(0,"utf8");process.stdout.write(JSON.stringify(${expr}))`;
  return runCmd('bun', ['-e', code], input);
}

function gitChangedFiles(tag, paths = []) {
  const args = ['diff', '--name-only', `refs/tags/${tag}`, 'HEAD', ...(paths.length > 0 ? ['--', ...paths] : [])];
  return runMust('git', args).split('\n').filter(Boolean);
}

function gitShow(tagOrRef, filePath, isFullRef = false) {
  const ref = isFullRef ? tagOrRef : `refs/tags/${tagOrRef}`;
  const res = runCmd('git', ['show', `${ref}:${filePath}`]);
  if (res.error) throw res.error;
  if (res.status === 0) return stripBom(res.stdout);
  const exists = runCmd('git', ['cat-file', '-e', `${ref}:${filePath}`]);
  if (exists.error || exists.status === 0) throw new Error(res.stderr || `Failed reading ${ref}:${filePath}`);
  return undefined;
}

function runMust(cmd, args, input) {
  const res = runCmd(cmd, args, input);
  if (res.error || res.status !== 0) throw res.error ?? new Error(res.stderr || `${cmd} failed`);
  return res.stdout;
}

function runCmd(cmd, args, input) {
  return spawnSync(cmd, args, { encoding: 'utf8', input, maxBuffer: MAX_BUFFER });
}

function readJson(file) {
  return parseJson(readText(file));
}

function readText(file) {
  return stripBom(fs.readFileSync(file, 'utf8'));
}

function parseJson(text) {
  return JSON.parse(stripBom(text));
}

function stripBom(text) {
  return text.replace(/^\uFEFF/u, '');
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, undefined, 2));
}

function allManifestDeps(pkg, rootPkg) {
  return { ...rootPkg?.devDependencies, ...pkg?.devDependencies, ...publishedDeps(pkg) };
}

function publishedDeps(pkg) {
  return { ...pkg?.dependencies, ...pkg?.optionalDependencies };
}

function manifestPathOf(dir) {
  return dir === '.' ? MANIFEST_FILE : `${dir}/${MANIFEST_FILE}`;
}

function isNamedFile(file, baseName) {
  return file === baseName || file.endsWith(`/${baseName}`);
}

function sha256(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}
