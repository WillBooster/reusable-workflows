const fs = require('node:fs');
const path = require('node:path');

const { detectPackageCargoChanges, publishedCrateDiff } = require('./cargoDeps.cjs');
const { detectJsLockfileChanges } = require('./jsDeps.cjs');
const {
  loadReleaseConfig,
  prependAnalyzer,
  prependPackageLocalPlugin,
  prependWorkspacePlugin,
} = require('./releaseConfig.cjs');
const {
  BUN_LOCK,
  MANIFEST_FILE,
  TEST_PATH_RE,
  allManifestDeps,
  expandBuildText,
  gitChangedFiles,
  gitShow,
  manifestPathOf,
  parseJson,
  parseJsonc,
  readJson,
  readText,
  runMust,
  stableStringify,
  writeJson,
} = require('./shared.cjs');

const DEP_PATCH_RULES = [
  { breaking: true, release: 'major' },
  { type: 'chore', scope: 'deps', release: 'patch' },
  { type: 'chore', scope: 'deps-*', release: 'patch' },
  { type: 'build', scope: 'deps', release: 'patch' },
  { type: 'build', scope: 'deps-*', release: 'patch' },
];

main();

function main() {
  if (!fs.existsSync(MANIFEST_FILE)) return;
  const manifest = readJson(MANIFEST_FILE);
  const releaseCfg = loadReleaseConfig('.', manifest);
  const usesMulti = Boolean(allManifestDeps(manifest)['@anolilab/multi-semantic-release']);

  if (process.env.FORCE_ALL === 'true') {
    applyForceAll(manifest, releaseCfg, usesMulti);
    return;
  }

  const state = createRepoState(manifest, releaseCfg.effective);
  if (usesMulti) {
    applyMultiDefaultBranch(state, manifest, releaseCfg);
    return;
  }
  applySingleDefaultBranch(state, releaseCfg);
}

function applyForceAll(manifest, releaseCfg, usesMulti) {
  if (usesMulti) {
    const settings = manifest['multi-release'];
    const external = findExternalMultiConfig(settings);
    if (external) {
      console.log(
        `::warning::Move the settings in ${external} to "multi-release" in package.json to release packages for a changed bun.lock.`
      );
    } else {
      const files = [...new Set([...(settings?.rootFiles?.files ?? []), BUN_LOCK])];
      manifest['multi-release'] = { ...settings, rootFiles: { ...settings?.rootFiles, files } };
      writeJson(MANIFEST_FILE, manifest);
    }
  }
  prependAnalyzer(releaseCfg, [
    { breaking: true, release: 'major' },
    { type: 'feat', release: 'minor' },
    { release: 'patch' },
  ]);
}

function findExternalMultiConfig(settings) {
  if (settings) return undefined;
  return fs.readdirSync('.').find((name) => /^(\.multi-releaserc|multi-release\.config\.)/u.test(name));
}

function createRepoState(manifest, effectiveRelease) {
  const plugins = (effectiveRelease.plugins ?? ['@semantic-release/npm']).map((plugin) => [plugin].flat());
  const publishPlugins = plugins.filter(
    ([name, opts]) =>
      (name === '@semantic-release/npm' && opts?.npmPublish !== false) ||
      name === '@willbooster/wb' ||
      name === '@willbooster/wb/release-plugin'
  );
  const deploysExec = plugins.some(
    ([name, opts]) =>
      name === '@semantic-release/exec' && (Boolean(opts?.publishCmd) || /\bdeploy\b/u.test(opts?.prepareCmd ?? ''))
  );
  const deploysService = Boolean(process.env.TRIGGER_DEPLOY_WORKFLOW) || publishPlugins.length === 0 || deploysExec;
  const tracked = runMust('git', ['ls-files']).split('\n').filter(Boolean);
  const trackedSet = new Set(tracked);
  const tags = runMust('git', ['tag', '--merged', 'HEAD']).split('\n').filter(Boolean);
  const bunLock = fs.existsSync(BUN_LOCK) ? parseJsonc(readText(BUN_LOCK)) : undefined;
  const workspaceDirs = discoverWorkspaces(manifest, bunLock, tracked, trackedSet);
  return {
    bunLock,
    bundledDevCache: new Map(),
    cache: new Map(),
    deploysService,
    manifest,
    publishPlugins,
    tags,
    tracked,
    trackedSet,
    workspaceDirs,
  };
}

function discoverWorkspaces(manifest, bunLock, tracked, trackedSet) {
  if (bunLock) {
    return Object.keys(bunLock.workspaces ?? {}).filter((dir) => dir && trackedSet.has(manifestPathOf(dir)));
  }
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
  const regexes = patterns
    .map((pat) => pat.replace(/^\.\//u, '').replace(/\/+$/u, ''))
    .filter(Boolean)
    .map(workspaceGlobToRegExp);
  if (regexes.length === 0) return [];
  return tracked
    .filter((file) => file !== MANIFEST_FILE && file.endsWith(`/${MANIFEST_FILE}`))
    .map((file) => path.posix.dirname(file))
    .filter((dir) => regexes.some((re) => re.test(dir)));
}

function workspaceGlobToRegExp(pattern) {
  const escaped = pattern
    .replaceAll(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replaceAll('**', '\0')
    .replaceAll('*', '[^/]+')
    .replaceAll('?', '[^/]')
    .replaceAll('\0', '.+');
  return new RegExp(`^${escaped}$`, 'u');
}

function applyMultiDefaultBranch(state, manifest, releaseCfg) {
  const settings = manifest['multi-release'];
  const byDir = {};
  const affected = [];
  for (const dir of state.workspaceDirs) {
    const outcome = evaluateWorkspaceDepRelease(state, settings, dir);
    if (!outcome) continue;
    byDir[fs.realpathSync(dir)] = { files: outcome.files, release: outcome.release };
    affected.push({ dir, pkg: outcome.pkg });
  }
  if (affected.length === 0) return;
  const pluginEntry = [path.resolve(__dirname, 'workspaceDepPlugin.cjs'), { byDir }];
  prependWorkspacePlugin(releaseCfg, pluginEntry);
  for (const { dir, pkg } of affected) {
    prependPackageLocalPlugin(dir, pkg, pluginEntry);
  }
}

function evaluateWorkspaceDepRelease(state, settings, dir) {
  const ignorePrivate = settings?.ignorePrivate ?? true;
  const pkg = readJson(manifestPathOf(dir));
  if ((ignorePrivate && pkg.private) || !pkg.name) return undefined;
  const tagFormat = resolveTagTemplate(settings?.tagFormat ?? '${name}@${version}', pkg.name);
  const lastTag = findLastTag(state.tags, tagFormat);
  const depRelease = classifyUnreleasedDepCommits(lastTag);
  if (!depRelease) return undefined;
  const change = resolveWorkspaceChange(state, dir, lastTag);
  return change.changed ? { files: change.files, pkg, release: depRelease } : undefined;
}

function resolveTagTemplate(rawFormat, packageName) {
  return rawFormat.replaceAll('${name}', packageName);
}

function resolveWorkspaceChange(state, dir, lastTag) {
  if (state.deploysService) return { changed: true, files: lastTag ? gitChangedFiles(lastTag) : [] };
  return lastTag ? detectPackageDepChanges(state, dir, lastTag) : { changed: false, files: [] };
}

function applySingleDefaultBranch(state, releaseCfg) {
  const lastTag = findLastTag(state.tags, releaseCfg.effective.tagFormat ?? 'v${version}');
  if (!classifyUnreleasedDepCommits(lastTag)) return;
  const pkgDirs = resolvePublishedPackageDirs(state);
  const crates = [...new Set(state.publishPlugins.map(([, opts]) => opts?.crate).filter(Boolean))];
  const shouldRelease =
    state.deploysService ||
    (Boolean(lastTag) &&
      (crates.some((crate) => publishedCrateDiff(state, crate, lastTag).length > 0) ||
        pkgDirs.some((dir) => detectPackageDepChanges(state, dir, lastTag).changed)));
  if (shouldRelease) prependAnalyzer(releaseCfg, DEP_PATCH_RULES);
}

function resolvePublishedPackageDirs(state) {
  return [
    ...new Set(
      state.publishPlugins.map(([, opts]) => {
        const raw = opts?.pkgRoot ? path.posix.normalize(opts.pkgRoot).replace(/\/+$/u, '') || '.' : '.';
        return state.trackedSet.has(manifestPathOf(raw)) ? raw : '.';
      })
    ),
  ];
}

function findLastTag(tags, template) {
  const escaped = template
    .replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    .replace('\\$\\{version\\}', '(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?');
  const pattern = new RegExp(`^${escaped}$`, 'u');
  let best;
  for (const tag of tags) {
    const match = pattern.exec(tag);
    if (!match) continue;
    const parsed = { major: +match[1], minor: +match[2], patch: +match[3], pre: match[4] ?? '' };
    if (!best || compareSemver(parsed, best.parsed) > 0) best = { parsed, tag };
  }
  return best?.tag;
}

function compareSemver(a, b) {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) return core;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre || !b.pre) return a.pre ? -1 : 1;
  return comparePrerelease(a.pre.split('.'), b.pre.split('.'));
}

function comparePrerelease(partsA, partsB) {
  const limit = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < limit; i++) {
    const diff = comparePrereleaseId(partsA[i], partsB[i]);
    if (diff !== 0) return diff;
  }
  return partsA.length - partsB.length;
}

function comparePrereleaseId(idA, idB) {
  if (idA === idB) return 0;
  const numA = /^\d+$/u.test(idA);
  const numB = /^\d+$/u.test(idB);
  if (numA && numB) return Number(idA) - Number(idB);
  if (numA !== numB) return numA ? -1 : 1;
  return idA < idB ? -1 : 1;
}

function classifyUnreleasedDepCommits(tag) {
  const range = tag ? `refs/tags/${tag}..HEAD` : 'HEAD';
  const raw = runMust('git', ['log', '--format=%H%x00%s%x00%b%x1e', '--end-of-options', range]);
  let matched = false;
  for (const record of raw.split('\x1e')) {
    const parts = record.trim().split('\x00');
    const subject = parts[1] ?? '';
    const body = parts[2] ?? '';
    if (!/^(?:chore|build)\(deps(?:-.*)?\)!?: /u.test(subject)) continue;
    matched = true;
    if (/^(?:chore|build)\(deps(?:-.*)?\)!: /u.test(subject) || /^BREAKING[ -]CHANGE:\s/mu.test(body)) {
      return 'major';
    }
  }
  return matched ? 'patch' : undefined;
}

function detectPackageDepChanges(state, dir, tag) {
  const mPath = manifestPathOf(dir);
  const baseText = gitShow(tag, mPath);
  if (baseText === undefined) return { changed: true, files: [mPath] };
  const headPkg = readJson(mPath);
  const basePkg = parseJson(baseText);
  if (manifestShippedFields(headPkg) !== manifestShippedFields(basePkg)) {
    return { changed: true, files: [mPath] };
  }
  const cargoChanges = detectPackageCargoChanges(state, dir, headPkg, tag);
  if (cargoChanges.length > 0) return { changed: true, files: cargoChanges };
  const pyChanges = detectPythonLockChanges(state, dir, headPkg, tag);
  if (pyChanges.length > 0) return { changed: true, files: pyChanges };
  return detectJsLockfileChanges(state, dir, headPkg, basePkg, tag);
}

function manifestShippedFields(pkg) {
  return stableStringify([
    pkg.bundleDependencies,
    pkg.bundledDependencies,
    pkg.dependencies,
    pkg.optionalDependencies,
    pkg.peerDependencies,
    pkg.peerDependenciesMeta,
  ]);
}

function detectPythonLockChanges(state, dir, headPkg, tag) {
  if (!/\b(?:uv|poetry)\b/u.test(expandBuildText(state, dir, headPkg))) return [];
  const pyLocks = state.tracked.filter((f) => !TEST_PATH_RE.test(f) && /(?:^|\/)(?:uv|poetry)\.lock$/u.test(f));
  return pyLocks.length > 0 ? gitChangedFiles(tag, pyLocks) : [];
}
