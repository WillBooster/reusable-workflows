const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const MAX_BUFFER = 256 * 1024 * 1024;
const MANIFEST_FILE = 'package.json';
const RELEASERC_FILE = '.releaserc.json';
const BUN_LOCK = 'bun.lock';
const CARGO_TOML = 'Cargo.toml';

module.exports = {
  BUN_LOCK,
  CARGO_TOML,
  MANIFEST_FILE,
  RELEASERC_FILE,
  allManifestDeps,
  evalInBun,
  gitChangedFiles,
  gitShow,
  isNamedFile,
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
  runCmd,
  runMust,
  stableStringify,
  writeJson,
};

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

const YAML_FALLBACK_ARGS = ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))'];

function parseJsonc(text) {
  return parseViaBunOrFallback('JSONC', 'ruby', YAML_FALLBACK_ARGS, text);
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
  return parseViaBunOrFallback('YAML', 'ruby', YAML_FALLBACK_ARGS, text);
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
  const args = ['diff', '--name-only', '-z', `refs/tags/${tag}`, 'HEAD', ...(paths.length > 0 ? ['--', ...paths] : [])];
  return runMust('git', args).split('\0').filter(Boolean);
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

function runMust(cmd, args, input, opts) {
  const res = runCmd(cmd, args, input, opts);
  if (res.error || res.status !== 0) throw res.error ?? new Error(res.stderr || `${cmd} failed`);
  return res.stdout;
}

function runCmd(cmd, args, input, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', input, maxBuffer: MAX_BUFFER, ...opts });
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

function stableStringify(value) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}
