const path = require('node:path');

const {
  CARGO_LOCK,
  CARGO_TOML,
  TEST_PATH_RE,
  expandBuildText,
  gitChangedFiles,
  gitShow,
  isNamedFile,
  parseToml,
  readAt,
  stableStringify,
} = require('./shared.cjs');

const CARGO_BUILD_RE = /\bcargo\s+(?:build|rustc)\b|\bwasm-pack\b/u;

module.exports = {
  detectPackageCargoChanges,
  publishedCrateDiff,
};

function publishedCrateDiff(state, crateName, tag) {
  const manifestFile = state.tracked.find(
    (file) => isNamedFile(file, CARGO_TOML) && readAt(state, 'HEAD', file, parseToml)?.package?.name === crateName
  );
  return manifestFile ? cargoManifestDiff(state, manifestFile, tag) : [];
}

function detectPackageCargoChanges(state, dir, headPkg, tag) {
  const localCargo = dir === '.' ? CARGO_TOML : `${dir}/${CARGO_TOML}`;
  if (state.trackedSet.has(localCargo) && readAt(state, 'HEAD', localCargo, parseToml)?.package?.name) {
    const diff = cargoManifestDiff(state, localCargo, tag);
    if (diff.length > 0) return diff;
  }
  const buildText = expandBuildText(state, dir, headPkg);
  const crateTomls = findShippedRustCrates(state, dir, headPkg, buildText);
  if (crateTomls.length > 0) {
    const manifestDiffs = crateTomls.flatMap((file) => cargoManifestDiff(state, file, tag));
    const lockDiffs = crateTomls.flatMap((file) => cargoLockClosureDiff(state, file, tag));
    return [...new Set([...manifestDiffs, ...lockDiffs])];
  }
  return fallbackCargoLockDiff(state, buildText, tag);
}

function findShippedRustCrates(state, dir, headPkg, buildText) {
  const candidates = state.tracked.filter((file) => !TEST_PATH_RE.test(file) && isNamedFile(file, CARGO_TOML));
  const ctx = {
    buildText,
    compilesRust: CARGO_BUILD_RE.test(buildText),
    dir,
    publishedEntries: normalizePublishedFiles(dir, headPkg.files ?? []),
    state,
  };
  return candidates.filter((file) => isShippedRustCrate(ctx, file));
}

function normalizePublishedFiles(dir, files) {
  return files.map((entry) => path.posix.normalize(dir === '.' ? entry : `${dir}/${entry}`).replace(/\/+$/u, ''));
}

function isShippedRustCrate(ctx, file) {
  const parsed = readAt(ctx.state, 'HEAD', file, parseToml);
  const crateName = parsed?.package?.name;
  if (!crateName) return false;
  const crateDir = path.posix.dirname(file);
  if (isPublishedPath(ctx.dir, ctx.publishedEntries, file, crateDir)) return true;
  const inPkgDir =
    ctx.dir === '.' ? !ctx.state.workspaceDirs.some((ws) => file.startsWith(`${ws}/`)) : file.startsWith(`${ctx.dir}/`);
  const isCdylib = Array.isArray(parsed.lib?.['crate-type']) && parsed.lib['crate-type'].includes('cdylib');
  if (isCdylib && inPkgDir) return true;
  return ctx.compilesRust && matchesCargoBuild(ctx.buildText, file, crateDir, crateName, inPkgDir);
}

function isPublishedPath(pkgDir, publishedEntries, file, crateDir) {
  const isSubCrate = pkgDir === '.' ? crateDir !== '.' : crateDir.startsWith(`${pkgDir}/`);
  return publishedEntries.some(
    (entry) =>
      file === entry ||
      file.startsWith(`${entry}/`) ||
      (isSubCrate && /\.(?:wasm|node)$/u.test(entry) && entry.startsWith(`${crateDir}/`))
  );
}

function matchesCargoBuild(buildText, file, crateDir, crateName, inPkgDir) {
  if (buildText.includes(file) || (crateDir !== '.' && buildText.includes(crateDir))) return true;
  if (buildText.includes(`-p ${crateName}`) || buildText.includes(`--package ${crateName}`)) return true;
  return inPkgDir && !/--manifest-path|-p\s|--package\s/u.test(buildText);
}

function fallbackCargoLockDiff(state, buildText, tag) {
  if (!CARGO_BUILD_RE.test(buildText)) return [];
  const hasCrateToml = state.tracked.some((file) => !TEST_PATH_RE.test(file) && isNamedFile(file, CARGO_TOML));
  if (hasCrateToml) return [];
  const locks = state.tracked.filter((file) => !TEST_PATH_RE.test(file) && isNamedFile(file, CARGO_LOCK));
  return locks.length > 0 ? gitChangedFiles(tag, locks) : [];
}

function cargoLockClosureDiff(state, crateTomlPath, tag) {
  const lockPath = findNearestAncestorFile(state.trackedSet, crateTomlPath, CARGO_LOCK);
  if (!lockPath || gitChangedFiles(tag, [lockPath]).length === 0) return [];
  const baseRef = `refs/tags/${tag}`;
  const baseLock = readAt(state, baseRef, lockPath, parseToml);
  if (!baseLock) return [lockPath];
  const headLock = readAt(state, 'HEAD', lockPath, parseToml);
  const headSig = computeCargoLockClosure(state, crateTomlPath, headLock, 'HEAD');
  const baseSig = computeCargoLockClosure(state, crateTomlPath, baseLock, baseRef);
  return headSig === baseSig ? [] : [lockPath];
}

function computeCargoLockClosure(state, crateTomlPath, lockToml, ref) {
  const ctx = {
    byName: groupLockPackages(lockToml?.package ?? []),
    localCrates: buildLocalCargoMap(state, ref),
    ref,
    resolved: {},
    state,
    visitedCrates: new Set(),
    visitedLock: new Set(),
  };
  visitLocalCrate(ctx, crateTomlPath);
  return stableStringify(ctx.resolved);
}

function groupLockPackages(packages) {
  const byName = new Map();
  for (const pkg of packages) {
    if (!byName.has(pkg.name)) byName.set(pkg.name, []);
    byName.get(pkg.name).push(pkg);
  }
  return byName;
}

function visitCargoDependency(ctx, depName) {
  if (ctx.localCrates.has(depName)) {
    visitLocalCrate(ctx, ctx.localCrates.get(depName));
  } else {
    visitLockedName(ctx, depName);
  }
}

function visitLocalCrate(ctx, tomlPath) {
  if (ctx.visitedCrates.has(tomlPath)) return;
  ctx.visitedCrates.add(tomlPath);
  const cargo = readAt(ctx.state, ctx.ref, tomlPath, parseToml);
  if (!cargo) return;
  const wsDeps = findNearestCargoWorkspaceDeps(ctx.state, ctx.ref, tomlPath);
  for (const depName of collectNonDevCargoPackageNames(cargo, wsDeps)) {
    visitCargoDependency(ctx, depName);
  }
}

function visitLockedName(ctx, name) {
  for (const entry of ctx.byName.get(name) ?? []) {
    const key = `${entry.name}@${entry.version}@${entry.source ?? ''}`;
    if (ctx.visitedLock.has(key)) continue;
    ctx.visitedLock.add(key);
    ctx.resolved[key] = [entry.version, entry.source ?? '', entry.checksum ?? ''];
    for (const rawDep of entry.dependencies ?? []) {
      visitCargoDependency(ctx, String(rawDep).split(' ')[0]);
    }
  }
}

function buildLocalCargoMap(state, ref) {
  const key = `LC:${ref}`;
  if (!state.cache.has(key)) {
    const map = new Map();
    for (const file of state.tracked) {
      if (TEST_PATH_RE.test(file) || !isNamedFile(file, CARGO_TOML)) continue;
      const parsed = readAt(state, ref, file, parseToml);
      if (parsed?.package?.name) map.set(parsed.package.name, file);
    }
    state.cache.set(key, map);
  }
  return state.cache.get(key);
}

function collectNonDevCargoPackageNames(cargo, wsDeps) {
  const maps = [
    cargo.dependencies,
    cargo['build-dependencies'],
    ...Object.values(cargo.target ?? {}).flatMap((t) => [t?.dependencies, t?.['build-dependencies']]),
  ];
  const names = new Set();
  for (const depMap of maps) {
    for (const [key, spec] of Object.entries(normalizeCargoDepMap(depMap, wsDeps) ?? {})) {
      names.add(typeof spec === 'object' && spec?.package ? spec.package : key);
    }
  }
  return [...names];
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

function findNearestAncestorFile(trackedSet, fromFile, targetName) {
  let cur = path.posix.dirname(fromFile);
  while (true) {
    const candidate = cur === '.' ? targetName : `${cur}/${targetName}`;
    if (trackedSet.has(candidate)) return candidate;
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
