const fs = require('node:fs');
const path = require('node:path');

const { RELEASERC_FILE, manifestPathOf, parseJson, parseRcOrYaml, readText, writeJson } = require('./shared.cjs');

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

function loadReleaseConfig(dir, manifest, { allowExtendsWithLocalPlugins = false } = {}) {
  const mPath = manifestPathOf(dir);
  if (manifest.release !== undefined && manifest.release !== null) {
    return buildResolvedConfig(dir, manifest, 'manifest', mPath, manifest.release, allowExtendsWithLocalPlugins);
  }
  for (const [relPath, format] of SEARCH_PLACES) {
    const fullPath = dir === '.' ? relPath : `${dir}/${relPath}`;
    if (!fs.existsSync(fullPath)) continue;
    if (format === 'code') {
      return { dir, effective: {}, kind: 'unsupported', label: fullPath, manifest, path: fullPath, raw: {} };
    }
    const raw = format === 'json' ? parseJson(readText(fullPath)) : parseRcOrYaml(readText(fullPath));
    return buildResolvedConfig(dir, manifest, 'file', fullPath, raw, allowExtendsWithLocalPlugins);
  }
  const defaultPath = dir === '.' ? RELEASERC_FILE : `${dir}/${RELEASERC_FILE}`;
  return { dir, effective: {}, kind: 'default', label: defaultPath, manifest, path: defaultPath, raw: {} };
}

function buildResolvedConfig(dir, manifest, baseKind, filePath, raw, allowExtendsWithLocalPlugins) {
  if (!isPlainObject(raw)) {
    return { dir, effective: {}, kind: 'unsupported', label: filePath, manifest, path: filePath, raw: {} };
  }
  const hasExtends = raw.extends !== undefined && raw.extends !== null;
  const supported = !hasExtends || (allowExtendsWithLocalPlugins && Array.isArray(raw.plugins));
  return {
    dir,
    effective: supported ? raw : {},
    kind: supported ? baseKind : 'unsupported',
    label: filePath,
    manifest,
    path: filePath,
    raw: supported ? raw : {},
  };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
