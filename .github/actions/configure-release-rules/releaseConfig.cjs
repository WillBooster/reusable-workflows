const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const {
  MANIFEST_FILE,
  RELEASERC_FILE,
  evalInBun,
  manifestPathOf,
  parseJson,
  parseRcOrYaml,
  parseYaml,
  readText,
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
      const loaded = tryLoadCodeFile(path.resolve(fullPath));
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
  const ok = effective.plugins === undefined || isSerializablePlugins(effective.plugins);
  return { effective, ok };
}

function loadExtendedConfig(workingDir, spec, seen) {
  const req = createRequire(path.resolve(workingDir, MANIFEST_FILE));
  const target = resolveExtendPath(req, workingDir, spec);
  if (!target || seen.has(target)) return { ok: false };
  const loaded = loadAnyConfigFile(req, target);
  if (!isPlainObject(loaded)) return { ok: false };
  const nextSeen = new Set(seen);
  nextSeen.add(target);
  return resolveEffectiveConfig(loaded, workingDir, nextSeen);
}

function resolveExtendPath(req, workingDir, spec) {
  try {
    return req.resolve(spec);
  } catch {
    const direct = path.resolve(workingDir, spec);
    return ['', '.json', '.yml', '.yaml'].map((ext) => `${direct}${ext}`).find((file) => fs.existsSync(file));
  }
}

function loadAnyConfigFile(req, target) {
  if (target.endsWith('.json')) return parseJson(readText(target));
  if (/\.ya?ml$/u.test(target)) return parseYaml(readText(target));
  return tryLoadCodeFile(target, req);
}

function tryLoadCodeFile(target, req = createRequire(path.resolve(MANIFEST_FILE))) {
  try {
    const mod = req(target);
    return isPlainObject(mod?.default) ? mod.default : mod;
  } catch {
    const sub = evalInBun('(await import(d)).default', target);
    try {
      return sub.status === 0 && sub.stdout ? JSON.parse(sub.stdout) : undefined;
    } catch {
      return undefined;
    }
  }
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
