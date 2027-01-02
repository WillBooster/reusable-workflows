const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { publishedCrateChanged } = require('./cargoDeps.cjs');
const {
  loadReleaseConfig,
  prependAnalyzer,
  prependPackageLocalPlugin,
  prependWorkspacePlugin,
} = require('./releaseConfig.cjs');
const {
  BUN_LOCK,
  MANIFEST_FILE,
  allManifestDeps,
  gitShow,
  manifestPathOf,
  parseJson,
  parseJsonc,
  readAt,
  readJson,
  readText,
  runCmd,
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

const DEFAULT_BRANCHES = [
  '+([0-9])?(.{+([0-9]),x}).x',
  'master',
  'main',
  'next',
  'next-major',
  { name: 'beta', prerelease: true },
  { name: 'alpha', prerelease: true },
];

const TREE_SITTER_JSON = 'tree-sitter.json';

main();

function main() {
  if (!fs.existsSync(MANIFEST_FILE)) return;
  const manifest = readJson(MANIFEST_FILE);
  const forceAll = process.env.FORCE_ALL === 'true';
  const releaseCfg = loadReleaseConfig('.', manifest, { allowExtendsWithLocalPlugins: forceAll });
  const usesMulti = Boolean(allManifestDeps(manifest)['@anolilab/multi-semantic-release']);

  if (forceAll) {
    applyForceAll(manifest, releaseCfg, usesMulti);
    return;
  }
  if (!usesMulti && releaseCfg.kind === 'unsupported') {
    prependAnalyzer(releaseCfg, DEP_PATCH_RULES);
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

function createRepoState(manifest, effectiveRelease) {
  const plugins = (effectiveRelease.plugins ?? ['@semantic-release/npm']).map((plugin) => [plugin].flat());
  const publishPlugins = plugins.filter(
    ([name, opts]) =>
      (name === '@semantic-release/npm' && opts?.npmPublish !== false) ||
      name === '@willbooster/wb' ||
      name === '@willbooster/wb/release-plugin'
  );
  const tracked = runMust('git', ['ls-files', '-z']).split('\0').filter(Boolean);
  const trackedSet = new Set(tracked);
  const tags = runMust('git', ['tag', '--merged', 'HEAD']).split('\n').filter(Boolean);
  const bunLock = fs.existsSync(BUN_LOCK) ? parseJsonc(readText(BUN_LOCK)) : undefined;
  return {
    activeBranch: resolveActiveBranch(effectiveRelease.branches),
    bunLock,
    cache: new Map(),
    manifest,
    publishPlugins,
    tagNotes: readSemanticReleaseNotes(),
    tags,
    tracked,
    trackedSet,
    workspaceDirs: discoverWorkspaces(manifest, bunLock, tracked, trackedSet),
  };
}

function resolveActiveBranch(configuredBranches) {
  const envRef = process.env.GITHUB_REF ?? '';
  const refName = envRef.startsWith('refs/heads/')
    ? envRef.slice('refs/heads/'.length)
    : runMust('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const entries = (configuredBranches === undefined ? DEFAULT_BRANCHES : [configuredBranches].flat()).map((item) =>
    typeof item === 'string' ? { name: item } : item
  );
  const entry = entries.find((item) => typeof item?.name === 'string' && matchesBranchPattern(item.name, refName));
  if (!entry?.prerelease) return { channel: entry?.channel ?? null, prerelease: undefined, type: 'release' };
  const preId = String(entry.prerelease === true ? refName : entry.prerelease);
  const channel = entry.channel === false ? null : (entry.channel ?? refName);
  return { channel, prerelease: preId, type: 'prerelease' };
}

function matchesBranchPattern(pattern, branchName) {
  if (pattern === branchName) return true;
  if (pattern === '+([0-9])?(.{+([0-9]),x}).x') return /^\d+(?:\.(?:\d+|x))?\.x$/u.test(branchName);
  return workspaceGlobToRegExp(pattern).test(branchName);
}

function readSemanticReleaseNotes() {
  fetchSemanticReleaseNotes();
  const map = new Map();
  const raw = runMust('git', [
    'log',
    '--tags=*',
    '--decorate-refs=refs/tags/*',
    '--no-walk',
    '--format=%d%x09%N',
    '--notes=refs/notes/semantic-release*',
  ]);
  for (const line of raw.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const noteText = line.slice(tab + 1).trim();
    if (!noteText) continue;
    const parsedNote = tryParseNote(noteText);
    if (!parsedNote) continue;
    for (const match of line.slice(0, tab).matchAll(/tag: ([^,)]+)/gu)) {
      map.set(match[1], parsedNote.channels ?? [null]);
    }
  }
  return map;
}

function fetchSemanticReleaseNotes() {
  if (runCmd('git', ['remote', 'get-url', 'origin']).status !== 0) return;
  const authArgs = process.env.GITHUB_TOKEN
    ? [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!f() { if [ "$1" = get ]; then printf "username=x-access-token\\npassword=%s\\n" "$GITHUB_TOKEN"; fi; }; f',
      ]
    : [];
  const fetchArgs = [
    ...authArgs,
    'fetch',
    '--quiet',
    '--force',
    'origin',
    '+refs/notes/semantic-release*:refs/notes/semantic-release*',
  ];
  if (runCmd('git', fetchArgs).status !== 0) runMust('git', fetchArgs);
}

function tryParseNote(noteText) {
  try {
    return parseJson(noteText);
  } catch {
    return undefined;
  }
}

function discoverWorkspaces(manifest, bunLock, tracked, trackedSet) {
  if (bunLock) {
    return Object.keys(bunLock.workspaces ?? {}).filter((dir) => dir && trackedSet.has(manifestPathOf(dir)));
  }
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
  const regexes = patterns
    .filter((pat) => typeof pat === 'string')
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
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll('\0', '.*');
  return new RegExp(`^${escaped}$`, 'u');
}

function applyMultiDefaultBranch(state, manifest, releaseCfg) {
  const settings = manifest['multi-release'];
  const external = findExternalMultiConfig(settings);
  if (external) {
    console.log(
      `::warning::Move the settings in ${external} to "multi-release" in package.json to release packages for dependency updates.`
    );
    return;
  }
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

function findExternalMultiConfig(settings) {
  if (settings) return undefined;
  return fs.readdirSync('.').find((name) => /^(\.multi-releaserc|multi-release\.config\.)/u.test(name));
}

function evaluateWorkspaceDepRelease(state, settings, dir) {
  const ignorePrivate = settings?.ignorePrivate ?? true;
  const pkg = readJson(manifestPathOf(dir));
  if ((ignorePrivate && pkg.private) || !pkg.name) return undefined;
  const tagFormat = resolveTagTemplate(settings?.tagFormat ?? '${name}@${version}', pkg.name);
  const lastTag = findLastTag(state, tagFormat);
  if (!lastTag) return undefined;
  const depOutcome = classifyWorkspaceDepCommits(state, dir, lastTag);
  return depOutcome ? { files: depOutcome.files, pkg, release: depOutcome.release } : undefined;
}

// @anolilab/multi-semantic-release compiles tagFormat via lodash.template, so callers use JS expressions on `name`
// (e.g. "${name === '@scope/main' ? 'v' : name + '@'}${version}") that literal string replacement cannot match.
function resolveTagTemplate(rawFormat, packageName) {
  if (!rawFormat.includes('${')) return rawFormat;
  const escaped = rawFormat.replaceAll('\\', '\\\\').replaceAll('`', '\\`');
  try {
    return String(vm.runInNewContext(`\`${escaped}\``, { name: packageName, version: '${version}' }, { timeout: 100 }));
  } catch {
    return rawFormat.replaceAll('${name}', packageName);
  }
}

function classifyWorkspaceDepCommits(state, dir, tag) {
  const commits = readDepCommits(tag);
  const files = new Set();
  let release;
  for (const commit of commits) {
    const touched = readCommitTouchedFiles(state, commit);
    const owners = touched.map((file) => [file, resolveOwningWorkspace(state.workspaceDirs, file)]);
    const relevant = owners.filter(([, owner]) => owner === '' || owner === dir);
    if (relevant.length === 0) continue;
    for (const [file] of relevant) files.add(file);
    const breakingForDir = commit.breaking && relevant.some(([, owner]) => owner === dir);
    release = breakingForDir || release === 'major' ? 'major' : 'patch';
  }
  return release ? { files: [...files].sort(), release } : undefined;
}

function readCommitTouchedFiles(state, { firstParent, sha }) {
  const key = `DT:${sha}`;
  if (!state.cache.has(key)) {
    const args = firstParent
      ? ['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', firstParent, sha]
      : ['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha];
    state.cache.set(key, runMust('git', args).split('\0').filter(Boolean));
  }
  return state.cache.get(key);
}

function resolveOwningWorkspace(workspaceDirs, filePath) {
  let owner = '';
  for (const ws of workspaceDirs) {
    if ((filePath === ws || filePath.startsWith(`${ws}/`)) && ws.length > owner.length) owner = ws;
  }
  return owner;
}

function applySingleDefaultBranch(state, releaseCfg) {
  const lastTag = findLastTag(state, releaseCfg.effective.tagFormat ?? 'v${version}');
  if (!lastTag || readDepCommits(lastTag).length === 0) return;
  const crates = [...new Set(state.publishPlugins.map(([, opts]) => opts?.crate).filter(Boolean))];
  const isGrammarRepo = crates.length > 0 && state.trackedSet.has(TREE_SITTER_JSON);
  if (!isGrammarRepo || Boolean(process.env.TRIGGER_DEPLOY_WORKFLOW)) {
    prependAnalyzer(releaseCfg, DEP_PATCH_RULES);
    return;
  }
  const pkgDirs = resolvePublishedPackageDirs(state);
  const changed =
    crates.some((crate) => publishedCrateChanged(state, crate, lastTag)) ||
    pkgDirs.some((dir) => grammarManifestChanged(state, dir, lastTag));
  if (changed) prependAnalyzer(releaseCfg, DEP_PATCH_RULES);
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

function grammarManifestChanged(state, dir, tag) {
  const mPath = manifestPathOf(dir);
  const baseText = gitShow(tag, mPath);
  if (baseText === undefined) return true;
  const headPkg = readJson(mPath);
  const basePkg = parseJson(baseText);
  const baseLock = state.bunLock ? readAt(state, `refs/tags/${tag}`, BUN_LOCK, parseJsonc) : undefined;
  return grammarShippedFields(headPkg, state.bunLock) !== grammarShippedFields(basePkg, baseLock);
}

function grammarShippedFields(pkg, bunLock) {
  const peers = pkg.peerDependencies ?? {};
  const copiedDevs = Object.fromEntries(
    Object.entries(pkg.devDependencies ?? {})
      .filter(([name]) => !Object.hasOwn(peers, name) && /(?:^|\/)tree-sitter-(?!cli$)/u.test(name))
      .map(([name, ver]) => [name, [ver, bunLock?.packages?.[name]?.[0] ?? '']])
  );
  return stableStringify([
    pkg.bundleDependencies,
    pkg.bundledDependencies,
    copiedDevs,
    pkg.dependencies,
    pkg.optionalDependencies,
    pkg.peerDependencies,
    pkg.peerDependenciesMeta,
  ]);
}

function findLastTag(state, template) {
  const escaped = template
    .replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    .replace('\\$\\{version\\}', '(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?');
  const pattern = new RegExp(`^${escaped}$`, 'u');
  let best;
  for (const tag of state.tags) {
    const match = pattern.exec(tag);
    if (!match) continue;
    const parsed = { major: +match[1], minor: +match[2], patch: +match[3], pre: match[4] ?? '' };
    if (Number.isNaN(parsed.major) || Number.isNaN(parsed.minor) || Number.isNaN(parsed.patch)) continue;
    if (!isTagEligibleForBranch(state, tag, parsed)) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) best = { parsed, tag };
  }
  return best?.tag;
}

function isTagEligibleForBranch(state, tag, parsed) {
  if (!parsed.pre) return true;
  const branch = state.activeBranch;
  if (branch.type !== 'prerelease') return false;
  if (!parsed.pre.split('.').includes(branch.prerelease)) return false;
  const channels = state.tagNotes.get(tag) ?? [null];
  return channels.some((ch) => ch === branch.channel || (!ch && !branch.channel));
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

function readDepCommits(tag) {
  const raw = runMust('git', [
    'log',
    '--format=%H%x00%P%x00%s%x00%b%x1e',
    '--end-of-options',
    `refs/tags/${tag}..HEAD`,
  ]);
  const commits = [];
  for (const record of raw.split('\x1e')) {
    const parts = record.trim().split('\x00');
    const sha = parts[0] ?? '';
    const firstParent = (parts[1] ?? '').split(' ').find(Boolean);
    const subject = parts[2] ?? '';
    const body = parts[3] ?? '';
    if (!sha || !/^(?:chore|build)\(deps(?:-.*)?\)!?: /u.test(subject)) continue;
    const breaking = /^(?:chore|build)\(deps(?:-.*)?\)!: /u.test(subject) || /^BREAKING[ -]CHANGE:\s/mu.test(body);
    commits.push({ breaking, firstParent, sha });
  }
  return commits;
}
