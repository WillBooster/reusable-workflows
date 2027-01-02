const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  RELEASERC_FILE,
  manifestPathOf,
  parseJson,
  parseRcOrYaml,
  parseYaml,
  readText,
  runCmd,
  writeJson,
} = require('./shared.cjs');

const DEFAULT_PLUGINS = [
  '@semantic-release/commit-analyzer',
  '@semantic-release/release-notes-generator',
  '@semantic-release/npm',
  '@semantic-release/github',
];

const SEARCH_PLACES = [
  ['.releaserc', 'rc'],
  ['.releaserc.json', 'json'],
  ['.releaserc.yaml', 'yaml'],
  ['.releaserc.yml', 'yaml'],
  ['.releaserc.js', 'code'],
  ['.releaserc.ts', 'code'],
  ['.releaserc.mjs', 'code'],
  ['.releaserc.cjs', 'code'],
  ['.config/releaserc', 'rc'],
  ['.config/releaserc.json', 'json'],
  ['.config/releaserc.yaml', 'yaml'],
  ['.config/releaserc.yml', 'yaml'],
  ['.config/releaserc.js', 'code'],
  ['.config/releaserc.ts', 'code'],
  ['.config/releaserc.mjs', 'code'],
  ['.config/releaserc.cjs', 'code'],
  ['release.config.js', 'code'],
  ['release.config.ts', 'code'],
  ['release.config.mjs', 'code'],
  ['release.config.cjs', 'code'],
];

const RELATIVE_EXTS = ['', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml'];
const CFG_MARKER = '\n__RFL_RELEASE_CFG__:';
const ESM_LOADER_SCRIPT = `
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const EXTS = ['.js', '.mjs', '.cjs', '.json'];
const req = createRequire(pathToFileURL(path.resolve(process.cwd(), 'noop.js')).href);
const isPlain = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const isSer = (v) => {
  if (v === undefined || v === null || typeof v === 'boolean' || typeof v === 'string') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isSer);
  return isPlain(v) && Object.values(v).every(isSer);
};
const loadSpec = async (id) => {
  try {
    return await import(id);
  } catch (err) {
    if (err?.code === 'ERR_IMPORT_ATTRIBUTE_MISSING' || err?.code === 'ERR_IMPORT_ASSERTION_TYPE_MISSING') {
      try {
        return await import(id, { with: { type: 'json' } });
      } catch {
        try {
          return { default: req(id) };
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }
};
const spec = process.env.RFL_SPEC;
let mod = await loadSpec(spec);
if (!mod && !spec.startsWith('file:') && !spec.startsWith('#')) {
  for (const sfx of [...EXTS, ...EXTS.map((e) => '/index' + e)]) {
    mod = await loadSpec(spec + sfx);
    if (mod) break;
  }
}
if (!mod) process.exit(2);
const cfg = mod.default !== undefined ? mod.default : mod;
if (!isPlain(cfg)) process.exit(2);
if (cfg.plugins !== undefined && cfg.plugins !== null && (!Array.isArray(cfg.plugins) || !isSer(cfg.plugins))) {
  process.exit(2);
}
process.stdout.write(${JSON.stringify(CFG_MARKER)} + JSON.stringify(cfg));
`;

module.exports = {
  DEFAULT_PLUGINS,
  insertPluginWithNotes,
  loadReleaseConfig,
  prependAnalyzer,
  prependPackageLocalPlugin,
  prependWorkspacePlugin,
};

function prependWorkspacePlugin(cfg, pluginEntry) {
  const list = cfg.effective.plugins ?? DEFAULT_PLUGINS;
  writeReleasePlugins(cfg, insertPluginWithNotes(list, pluginEntry));
}

function prependPackageLocalPlugin(dir, manifest, pluginEntry) {
  const localCfg = loadReleaseConfig(dir, manifest);
  if (localCfg.kind === 'default') return;
  if (localCfg.kind === 'unsupported') {
    writeReleasePlugins(localCfg, []);
    return;
  }
  if (Array.isArray(localCfg.effective.plugins)) {
    writeReleasePlugins(localCfg, insertPluginWithNotes(localCfg.effective.plugins, pluginEntry));
  }
}

function insertPluginWithNotes(plugins, pluginEntry) {
  const notesIndex = plugins.findIndex((item) => [item].flat()[0] === '@semantic-release/release-notes-generator');
  if (notesIndex < 0) return [pluginEntry, ...plugins];
  return [...plugins.slice(0, notesIndex + 1), pluginEntry, ...plugins.slice(notesIndex + 1)];
}

function prependAnalyzer(cfg, releaseRules) {
  if (cfg.kind === 'unsupported') {
    writeReleasePlugins(cfg, []);
    return;
  }
  const analyzer = '@semantic-release/commit-analyzer';
  const plugins = cfg.effective.plugins ?? DEFAULT_PLUGINS;
  const opts = plugins.map((plugin) => [plugin].flat()).find(([name]) => name === analyzer)?.[1];
  const hasBreaking = opts?.preset === 'conventionalcommits' || Boolean(opts?.parserOpts?.breakingHeaderPattern);
  const isDefaultAngular = (!opts?.preset || opts.preset === 'angular') && !opts?.parserOpts?.headerPattern;
  if (!hasBreaking && !isDefaultAngular) {
    console.log(
      `::warning::No analyzer options in ${cfg.label} say how to parse breaking headers, so the commits of this release follow only the rules of the repository.`
    );
    return;
  }
  const parserOpts = buildAnalyzerParserOpts(opts, hasBreaking);
  const entry = [analyzer, { ...opts, ...(parserOpts ? { parserOpts } : {}), releaseRules }];
  writeReleasePlugins(cfg, [entry, ...plugins]);
}

function buildAnalyzerParserOpts(opts, hasBreaking) {
  if (hasBreaking) return opts.parserOpts;
  const prefix = '^(\\w*)(?:\\(((?:(?!\\)!?: ).)*)\\))?';
  return {
    headerPattern: `${prefix}!?: (.*)$`,
    breakingHeaderPattern: `${prefix}!: (.*)$`,
    noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
    ...opts?.parserOpts,
  };
}

function writeReleasePlugins(cfg, plugins) {
  if (cfg.kind === 'unsupported') {
    console.log(
      `::warning::Cannot safely augment release configuration in ${cfg.label}; following the repository's release rules.`
    );
    return;
  }
  const updated = { ...cfg.raw, plugins };
  if (cfg.kind === 'manifest') {
    cfg.manifest.release = updated;
    writeJson(cfg.path, cfg.manifest);
    return;
  }
  fs.mkdirSync(path.dirname(cfg.path), { recursive: true });
  writeJson(cfg.path, updated);
}

function loadReleaseConfig(dir, manifest) {
  const mPath = manifestPathOf(dir);
  if (manifest.release !== undefined && manifest.release !== null) {
    return buildResolvedConfig(dir, manifest, 'manifest', mPath, manifest.release);
  }
  for (const [relPath, format] of SEARCH_PLACES) {
    const fullPath = dir === '.' ? relPath : `${dir}/${relPath}`;
    if (!fs.existsSync(fullPath)) continue;
    if (format === 'code') {
      const loaded = loadCodeModuleEsm(dir, pathToFileURL(path.resolve(fullPath)).href);
      const resolved = isPlainObject(loaded) ? resolveEffectiveConfig(loaded, dir) : { effective: {} };
      return {
        dir,
        effective: resolved.effective,
        kind: 'unsupported',
        label: fullPath,
        manifest,
        path: fullPath,
        raw: {},
      };
    }
    const raw = format === 'json' ? parseJson(readText(fullPath)) : parseRcOrYaml(readText(fullPath));
    return buildResolvedConfig(dir, manifest, 'file', fullPath, raw);
  }
  const defaultPath = dir === '.' ? RELEASERC_FILE : `${dir}/${RELEASERC_FILE}`;
  return { dir, effective: {}, kind: 'default', label: defaultPath, manifest, path: defaultPath, raw: {} };
}

function buildResolvedConfig(dir, manifest, baseKind, filePath, raw) {
  if (!isPlainObject(raw)) {
    return { dir, effective: {}, kind: 'unsupported', label: filePath, manifest, path: filePath, raw: {} };
  }
  const resolved = resolveEffectiveConfig(raw, dir);
  return {
    dir,
    effective: resolved.effective,
    kind: resolved.ok ? baseKind : 'unsupported',
    label: filePath,
    manifest,
    path: filePath,
    raw,
  };
}

function resolveEffectiveConfig(rawConfig, workingDir, seen = new Set()) {
  if (rawConfig.extends === undefined) {
    const ok = rawConfig.plugins === undefined || isSerializablePlugins(rawConfig.plugins);
    return { effective: rawConfig, ok };
  }
  const specs = Array.isArray(rawConfig.extends) ? rawConfig.extends : [rawConfig.extends];
  let merged = {};
  for (const spec of specs) {
    const ext = typeof spec === 'string' ? loadExtendedConfig(workingDir, spec, seen) : { ok: false };
    if (!ext.ok) return { effective: { ...merged, ...rawConfig }, ok: false };
    merged = { ...merged, ...ext.effective };
  }
  const effective = { ...merged, ...rawConfig };
  const inheritedRelative = rawConfig.plugins === undefined && hasRelativeSharePlugin(effective.plugins);
  const ok = !inheritedRelative && (effective.plugins == null || isSerializablePlugins(effective.plugins));
  return { effective, ok };
}

function loadExtendedConfig(workingDir, spec, seen) {
  const isPathSpec =
    spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || path.isAbsolute(spec);
  const localFile = isPathSpec ? resolveRelativeShareFile(workingDir, spec) : undefined;
  if (isPathSpec && !localFile) return { ok: false };
  const key = localFile ?? `pkg:${path.resolve(workingDir)}:${spec}`;
  if (seen.has(key)) return { ok: false };
  const loaded = localFile ? loadLocalShareFile(workingDir, localFile) : loadCodeModuleEsm(workingDir, spec);
  if (!isPlainObject(loaded)) return { ok: false };
  const nextSeen = new Set(seen);
  nextSeen.add(key);
  return resolveEffectiveConfig(loaded, workingDir, nextSeen);
}

function resolveRelativeShareFile(workingDir, spec) {
  const direct = path.resolve(workingDir, spec);
  for (const ext of RELATIVE_EXTS) {
    const candidate = `${direct}${ext}`;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    for (const ext of RELATIVE_EXTS.slice(1)) {
      const idx = path.join(direct, `index${ext}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx;
    }
  }
  return undefined;
}

function loadLocalShareFile(workingDir, target) {
  if (target.endsWith('.json')) return parseJson(readText(target));
  if (/\.ya?ml$/u.test(target)) return parseYaml(readText(target));
  return loadCodeModuleEsm(workingDir, pathToFileURL(target).href);
}

function loadCodeModuleEsm(workingDir, specifier) {
  const res = runCmd('node', ['--input-type=module', '-e', ESM_LOADER_SCRIPT], '', {
    cwd: path.resolve(workingDir),
    env: { ...process.env, RFL_SPEC: specifier },
  });
  if (res.status !== 0 || !res.stdout) return undefined;
  const idx = res.stdout.lastIndexOf(CFG_MARKER);
  if (idx < 0) return undefined;
  try {
    return JSON.parse(res.stdout.slice(idx + CFG_MARKER.length));
  } catch {
    return undefined;
  }
}

function hasRelativeSharePlugin(plugins) {
  if (!Array.isArray(plugins)) return false;
  return plugins.some((item) => {
    const name = [item].flat()[0];
    return (
      typeof name === 'string' && (name === '.' || name === '..' || name.startsWith('./') || name.startsWith('../'))
    );
  });
}

function isSerializablePlugins(plugins) {
  if (!Array.isArray(plugins)) return false;
  return plugins.every((item) => {
    if (typeof item === 'string') return true;
    return Array.isArray(item) && typeof item[0] === 'string' && item.length <= 2 && isJsonSerializable(item[1]);
  });
}

function isJsonSerializable(value) {
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonSerializable);
  return isPlainObject(value) && Object.values(value).every(isJsonSerializable);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
