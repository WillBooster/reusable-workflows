const path = require('node:path');

const {
  CARGO_TOML,
  gitChangedFiles,
  gitShow,
  isNamedFile,
  parseToml,
  readAt,
  stableStringify,
} = require('./shared.cjs');

module.exports = {
  publishedCrateDiff,
};

function publishedCrateDiff(state, crateName, tag) {
  const manifestFile = state.tracked.find(
    (file) => isNamedFile(file, CARGO_TOML) && readAt(state, 'HEAD', file, parseToml)?.package?.name === crateName
  );
  return manifestFile ? cargoManifestDiff(state, manifestFile, tag) : [];
}

function cargoManifestDiff(state, file, tag) {
  const baseText = gitShow(tag, file);
  if (baseText === undefined) return [file];
  const wsToml = findNearestCargoWorkspaceFile(state, 'HEAD', file);
  const headWs = findNearestCargoWorkspaceDeps(state, 'HEAD', file);
  const baseWs = findNearestCargoWorkspaceDeps(state, `refs/tags/${tag}`, file);
  const headFields = cargoShippedFields(readAt(state, 'HEAD', file, parseToml), headWs);
  const baseFields = cargoShippedFields(parseToml(baseText), baseWs);
  if (headFields === baseFields) return [];
  const wsDiff = wsToml && wsToml !== file ? gitChangedFiles(tag, [wsToml]) : [];
  return [file, ...wsDiff];
}

function findNearestCargoWorkspaceDeps(state, ref, tomlPath) {
  const wsFile = findNearestCargoWorkspaceFile(state, ref, tomlPath);
  return wsFile ? readAt(state, ref, wsFile, parseToml)?.workspace?.dependencies : undefined;
}

function findNearestCargoWorkspaceFile(state, ref, fromFile) {
  let cur = path.posix.dirname(fromFile);
  while (true) {
    const candidate = cur === '.' ? CARGO_TOML : `${cur}/${CARGO_TOML}`;
    if (state.trackedSet.has(candidate) && readAt(state, ref, candidate, parseToml)?.workspace) return candidate;
    if (cur === '.') return undefined;
    cur = path.posix.dirname(cur);
  }
}

function cargoShippedFields(cargo, wsDeps) {
  const targets = {};
  for (const [key, val] of Object.entries(cargo?.target ?? {})) {
    const buildDeps = normalizeCargoDepMap(val?.['build-dependencies'], wsDeps);
    const runDeps = normalizeCargoDepMap(val?.dependencies, wsDeps);
    if (buildDeps || runDeps) targets[key] = [buildDeps, runDeps];
  }
  return stableStringify([
    normalizeCargoDepMap(cargo?.['build-dependencies'], wsDeps),
    normalizeCargoDepMap(cargo?.dependencies, wsDeps),
    Object.keys(targets).length > 0 ? targets : undefined,
  ]);
}

function normalizeCargoDepMap(depMap, wsDeps) {
  if (!depMap || typeof depMap !== 'object') return undefined;
  const entries = Object.entries(depMap);
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.map(([name, spec]) => [name, normalizeCargoDepSpec(spec, wsDeps?.[name])]));
}

function normalizeCargoDepSpec(spec, inherited) {
  if (!spec || typeof spec !== 'object') return spec;
  if (spec.workspace !== true) return normalizeFeatureOrder(spec);
  const baseObj = typeof inherited === 'string' ? { version: inherited } : { ...inherited };
  const { workspace: _w, ...memberObj } = spec;
  const combinedFeatures = [...new Set([...(baseObj.features ?? []), ...(memberObj.features ?? [])])].sort();
  const merged = { ...baseObj, ...memberObj };
  if (Array.isArray(baseObj.features) || Array.isArray(memberObj.features)) {
    merged.features = combinedFeatures;
  }
  return merged;
}

function normalizeFeatureOrder(specObj) {
  if (!Array.isArray(specObj.features)) return specObj;
  return { ...specObj, features: [...new Set(specObj.features)].sort() };
}
