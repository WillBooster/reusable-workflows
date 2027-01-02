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
  const targets = Object.fromEntries(
    Object.entries(cargo?.target ?? {}).map(([key, val]) => [
      key,
      [normalizeCargoDepMap(val?.['build-dependencies'], wsDeps), normalizeCargoDepMap(val?.dependencies, wsDeps)],
    ])
  );
  return stableStringify([
    normalizeCargoDepMap(cargo?.['build-dependencies'], wsDeps),
    normalizeCargoDepMap(cargo?.dependencies, wsDeps),
    targets,
  ]);
}

function normalizeCargoDepMap(depMap, wsDeps) {
  if (!depMap || typeof depMap !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(depMap).map(([name, spec]) => {
      if (spec && typeof spec === 'object' && spec.workspace === true) {
        const base = wsDeps?.[name];
        const { workspace: _w, ...rest } = spec;
        return [name, { ...(typeof base === 'string' ? { version: base } : base), ...rest }];
      }
      return [name, spec];
    })
  );
}
