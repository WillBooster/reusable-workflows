const fs = require('node:fs');
const path = require('node:path');

const {
  BUN_LOCK,
  MANIFEST_FILE,
  YARN_LOCK,
  allManifestDeps,
  evalInBun,
  expandBuildText,
  gitChangedFiles,
  gitShow,
  listPackageTrackedFiles,
  manifestPathOf,
  parseJsonc,
  parseYaml,
  publishedDeps,
  readAt,
  readJson,
  readText,
  sha256,
  stableStringify,
} = require('./shared.cjs');

const APP_BUILD_RE =
  /\b(?:build-ts|start)\s+app\b|\b(?:buildAppWithNotices|esbuild|vite\s+build|webpack|tsup|rollup)\b/u;
const JS_BUNDLER_RE = /\b(?:build-ts|rolldown)\b/u;
const SOURCE_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

module.exports = {
  detectJsLockfileChanges,
};

function detectJsLockfileChanges(state, dir, headPkg, basePkg, tag) {
  const extraDevs = selectBundledDevRoots(state, dir);
  const baseRef = `refs/tags/${tag}`;
  const headRoots = rootsForManifest(state, dir, headPkg, extraDevs, 'HEAD');
  const baseRoots = rootsForManifest(state, dir, basePkg, extraDevs, baseRef);
  if (headRoots.length === 0 && baseRoots.length === 0) return { changed: false, files: [] };
  if (state.bunLock) return detectBunChanges(state, dir, { baseRef, baseRoots, headRoots, tag });
  if (fs.existsSync(YARN_LOCK)) {
    return detectYarnChanges(state, dir, { basePkg, baseRef, baseRoots, headPkg, headRoots });
  }
  return { changed: false, files: [] };
}

function rootsForManifest(state, dir, pkg, extraDevs, ref) {
  const rootPkg =
    dir === '.' ? (ref === 'HEAD' ? state.manifest : (readAt(state, ref, MANIFEST_FILE) ?? {})) : undefined;
  const availableDevs = { ...rootPkg?.devDependencies, ...pkg?.devDependencies };
  const activeDevs = extraDevs.filter((name) => name in availableDevs);
  return [...new Set([...Object.keys(publishedDeps(pkg)), ...activeDevs])].toSorted();
}

function detectBunChanges(state, dir, { baseRef, baseRoots, headRoots, tag }) {
  const baseLock = readAt(state, baseRef, BUN_LOCK, parseJsonc);
  if (!baseLock) return { changed: true, files: [BUN_LOCK] };
  const wsKey = dir === '.' ? '' : dir;
  const headCl = computeBunClosure(state, state.bunLock, wsKey, headRoots, 'HEAD');
  const baseCl = computeBunClosure(state, baseLock, wsKey, baseRoots, baseRef);
  if (headCl.sig === baseCl.sig) return { changed: false, files: [] };
  const changedPatches = [...headCl.patches]
    .filter(([patchFile, blob]) => baseCl.patches.get(patchFile) !== blob)
    .map(([patchFile]) => patchFile);
  return { changed: true, files: [...gitChangedFiles(tag, [BUN_LOCK]), ...changedPatches] };
}

function detectYarnChanges(state, dir, { basePkg, baseRef, baseRoots, headPkg, headRoots }) {
  const headYarn = readAt(state, 'HEAD', YARN_LOCK, parseYarnLock);
  const baseYarn = readAt(state, baseRef, YARN_LOCK, parseYarnLock);
  if (!baseYarn) return { changed: true, files: [YARN_LOCK] };
  const headSig = computeYarnClosure(state, headYarn, dir, headPkg, headRoots, 'HEAD');
  const baseSig = computeYarnClosure(state, baseYarn, dir, basePkg, baseRoots, baseRef);
  return { changed: headSig !== baseSig, files: headSig !== baseSig ? [YARN_LOCK] : [] };
}

function computeBunClosure(state, lock, wsPath, startNames, ref) {
  const ws = lock.workspaces?.[wsPath];
  const patches = new Map();
  if (!ws || !lock.packages) return { patches, sig: '' };
  const parent = wsPath ? [ws.name || path.posix.basename(wsPath)] : [];
  const ctx = { active: new Set(), lock, memo: new Map(), patches, ref, state };
  const roots = {};
  for (const name of startNames) {
    const id = visitBunKey(ctx, resolveBunKey(lock, parent, name));
    if (id) roots[name] = id;
  }
  return { patches, sig: stableStringify(roots) };
}

function visitBunKey(ctx, keyPath) {
  if (!keyPath) return undefined;
  const key = keyPath.join('/');
  if (ctx.memo.has(key)) return ctx.memo.get(key);
  const entry = ctx.lock.packages[key];
  if (!Array.isArray(entry) || typeof entry[0] !== 'string') return undefined;
  if (ctx.active.has(key)) return `cycle:${entry[0]}`;
  ctx.active.add(key);
  const digest = hashBunEntry(ctx, keyPath, entry);
  ctx.active.delete(key);
  ctx.memo.set(key, digest);
  return digest;
}

function hashBunEntry(ctx, keyPath, entry) {
  const sep = entry[0].indexOf('@', 1);
  const resolution = sep > 0 ? entry[0].slice(sep + 1) : '';
  if (resolution.startsWith('workspace:')) {
    return hashBunWorkspaceEntry(ctx, resolution.slice('workspace:'.length));
  }
  return hashBunRegistryEntry(ctx, keyPath, entry);
}

function hashBunWorkspaceEntry(ctx, wsDir) {
  const targetWs = ctx.lock.workspaces?.[wsDir] ?? {};
  const wsParent = wsDir ? [targetWs.name || path.posix.basename(wsDir)] : [];
  const extraDevs = selectBundledDevRoots(ctx.state, wsDir || '.').filter((d) => d in (targetWs.devDependencies ?? {}));
  const depNames = [...new Set([...Object.keys(publishedDeps(targetWs)), ...extraDevs])].toSorted();
  const edges = {};
  for (const dep of depNames) {
    const child = visitBunKey(ctx, resolveBunKey(ctx.lock, wsParent, dep));
    if (child) edges[dep] = child;
  }
  return sha256(['ws', wsDir, edges]);
}

function hashBunRegistryEntry(ctx, keyPath, entry) {
  const patchPath = ctx.lock.patchedDependencies?.[entry[0]] ?? '';
  const patchBlob = patchPath ? (gitShow(ctx.ref, patchPath, true) ?? '') : '';
  if (patchPath) ctx.patches.set(patchPath, patchBlob);
  const integrity = entry.slice(1).find((item) => typeof item === 'string' && item.includes('-')) ?? '';
  const lists = entry.slice(1).find((item) => typeof item === 'object' && item !== null) ?? {};
  const edges = {};
  for (const dep of Object.keys(publishedDeps(lists)).toSorted()) {
    const child = visitBunKey(ctx, resolveBunKey(ctx.lock, keyPath, dep));
    if (child) edges[dep] = child;
  }
  return sha256([entry[0], integrity, patchPath, patchBlob, edges]);
}

function resolveBunKey(lock, parent, name) {
  for (let depth = parent.length; depth >= 0; depth--) {
    const candidate = [...parent.slice(0, depth), name];
    if (candidate.join('/') in lock.packages) return candidate;
  }
  return undefined;
}

function parseYarnLock(text) {
  return /^__metadata:/mu.test(text) ? parseYarnBerry(text) : parseYarnClassic(text);
}

function parseYarnBerry(text) {
  const map = new Map();
  for (const [rawKey, entry] of Object.entries(parseYaml(text) ?? {})) {
    if (rawKey === '__metadata' || !entry || typeof entry !== 'object') continue;
    const rec = {
      deps: publishedDeps(entry),
      tuple: [entry.version ?? '', entry.resolution ?? '', entry.checksum ?? ''],
    };
    for (const sel of splitYarnSelectors(rawKey)) {
      map.set(sel, rec);
      const idx = sel.indexOf('@npm:', 1);
      if (idx > 0) map.set(`${sel.slice(0, idx)}@${sel.slice(idx + 5)}`, rec);
    }
  }
  return map;
}

function parseYarnClassic(text) {
  const map = new Map();
  const kvRe = /^("[^"\\]*(?:\\.[^"\\]*)*"|\S+)\s+(.*)$/u;
  const cursor = { current: undefined, subDeps: undefined };
  for (const raw of text.split(/\r?\n/u)) {
    processYarnClassicLine(map, cursor, raw, kvRe);
  }
  return map;
}

function processYarnClassicLine(map, cursor, raw, kvRe) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return;
  const indent = raw.length - raw.trimStart().length;
  if (indent === 0 && trimmed.endsWith(':')) {
    cursor.current = { deps: {}, tuple: ['', '', ''] };
    cursor.subDeps = undefined;
    for (const sel of splitYarnSelectors(trimmed.slice(0, -1)).map(unquoteYarn)) map.set(sel, cursor.current);
    return;
  }
  if (indent === 2 && cursor.current) {
    cursor.subDeps = applyYarnClassicField(cursor.current, trimmed, kvRe);
    return;
  }
  if (indent >= 4 && cursor.subDeps) {
    const match = kvRe.exec(trimmed);
    if (match) cursor.subDeps[unquoteYarn(match[1])] = unquoteYarn(match[2]);
  }
}

function applyYarnClassicField(current, trimmed, kvRe) {
  if (trimmed.endsWith(':')) {
    const section = unquoteYarn(trimmed.slice(0, -1));
    return section === 'dependencies' || section === 'optionalDependencies' ? current.deps : undefined;
  }
  const match = kvRe.exec(trimmed);
  const idx = match ? ['version', 'resolved', 'integrity'].indexOf(unquoteYarn(match[1])) : -1;
  if (idx >= 0) current.tuple[idx] = unquoteYarn(match[2]);
  return undefined;
}

function splitYarnSelectors(input) {
  return (input.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[^,]+/gu) ?? []).map((item) => item.trim()).filter(Boolean);
}

function unquoteYarn(value) {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? JSON.parse(trimmed) : trimmed;
}

function computeYarnClosure(state, lockMap, dir, pkg, startNames, ref) {
  const specs = allManifestDeps(pkg, dir === '.' ? readAt(state, ref, MANIFEST_FILE) : undefined);
  const ctx = { lockMap, ref, resolved: {}, state, visited: new Set() };
  for (const name of startNames) {
    if (name in specs) visitYarnSpec(ctx, name, `${specs[name]}`);
  }
  return stableStringify(ctx.resolved);
}

function visitYarnSpec(ctx, name, range) {
  const key = `${name}@${range}`;
  if (ctx.visited.has(key)) return;
  ctx.visited.add(key);
  const entry = ctx.lockMap.get(key) ?? ctx.lockMap.get(`${name}@npm:${range}`);
  const wsMatch = resolveYarnWorkspace(ctx, name, range, entry);
  if (wsMatch) {
    visitYarnWorkspace(ctx, wsMatch);
    return;
  }
  ctx.resolved[key] = entry ? entry.tuple : [range];
  for (const [dep, depRange] of Object.entries(entry?.deps ?? {})) {
    visitYarnSpec(ctx, dep, `${depRange}`);
  }
}

function resolveYarnWorkspace(ctx, name, range, entry) {
  const isWs = range.startsWith('workspace:') || `${entry?.tuple[1]}`.includes('@workspace:') || !entry;
  return isWs ? findWorkspacePackage(ctx.state, ctx.ref, name) : undefined;
}

function visitYarnWorkspace(ctx, wsMatch) {
  const wsSpecs = allManifestDeps(wsMatch.pkg);
  const extraDevs = selectBundledDevRoots(ctx.state, wsMatch.dir).filter(
    (d) => d in (wsMatch.pkg.devDependencies ?? {})
  );
  const wsRoots = [...new Set([...Object.keys(publishedDeps(wsMatch.pkg)), ...extraDevs])];
  for (const dep of wsRoots) {
    if (dep in wsSpecs) visitYarnSpec(ctx, dep, `${wsSpecs[dep]}`);
  }
}

function findWorkspacePackage(state, ref, name) {
  const headDir = workspaceMapAt(state, 'HEAD').get(name)?.dir;
  if (headDir) {
    const pkg = readAt(state, ref, manifestPathOf(headDir));
    if (pkg?.name === name) return { dir: headDir, pkg };
  }
  return workspaceMapAt(state, ref).get(name);
}

function workspaceMapAt(state, ref) {
  const cacheKey = `WS:${ref}`;
  if (!state.cache.has(cacheKey)) {
    const map = new Map();
    for (const dir of ['.', ...state.workspaceDirs]) {
      const pkg = readAt(state, ref, manifestPathOf(dir));
      if (pkg?.name) map.set(pkg.name, { dir, pkg });
    }
    state.cache.set(cacheKey, map);
  }
  return state.cache.get(cacheKey);
}

function selectBundledDevRoots(state, dir) {
  if (state.bundledDevCache.has(dir)) return state.bundledDevCache.get(dir);
  state.bundledDevCache.set(dir, []);
  const mPath = manifestPathOf(dir);
  if (!fs.existsSync(mPath)) return [];
  const pkg = readJson(mPath);
  const peers = new Set(Object.keys(pkg.peerDependencies ?? {}));
  const devs = Object.keys({ ...(dir === '.' ? state.manifest.devDependencies : {}), ...pkg.devDependencies }).filter(
    (name) => !peers.has(name)
  );
  if (devs.length === 0) return [];
  const selected = new Set(selectGrammarDevInputs(state, dir, pkg, devs));
  const buildText = expandBuildText(state, dir, pkg);
  if (APP_BUILD_RE.test(buildText) || JS_BUNDLER_RE.test(buildText)) {
    for (const dep of selectJsBundledDevs(state, dir, buildText, devs)) selected.add(dep);
  }
  const result = [...selected].toSorted();
  state.bundledDevCache.set(dir, result);
  return result;
}

function selectGrammarDevInputs(state, dir, pkg, devs) {
  const rels = listPackageTrackedFiles(state.tracked, dir);
  const copyText = rels
    .filter(([, rel]) => /^scripts?\/(?:copy-|generate|build-release)/u.test(rel))
    .map(([full]) => readText(full))
    .join('\n');
  const isGrammar =
    Boolean(pkg.scripts?.['build-wasm']) ||
    state.publishPlugins.some(([name, opts]) => name === '@willbooster/wb/release-plugin' && Boolean(opts?.crate));
  return devs.filter(
    (dev) => copyText.includes(`node_modules/${dev}`) || (isGrammar && /(?:^|\/)tree-sitter-(?!cli$)/u.test(dev))
  );
}

function selectJsBundledDevs(state, dir, buildText, devs) {
  const seedFiles = listPackageSeedFiles(state.tracked, dir);
  if (seedFiles.length > 0) {
    const imported = scanReachablePackages(seedFiles, state.trackedSet);
    return devs.filter((dev) => imported.has(dev));
  }
  return APP_BUILD_RE.test(buildText) ? devs.filter((dev) => !isDevOnlyTool(dev)) : [];
}

function listPackageSeedFiles(tracked, dir) {
  return listPackageTrackedFiles(tracked, dir)
    .filter(
      ([, rel]) =>
        (/^(?:src|bin|lib|app|common)\/.*\.[cm]?[jt]sx?$/u.test(rel) || /^index\.[cm]?[jt]sx?$/u.test(rel)) &&
        !/\.(?:test|spec|bench)\.[cm]?[jt]sx?$/u.test(rel)
    )
    .map(([full]) => full);
}

function scanReachablePackages(seedFiles, trackedSet) {
  const visited = new Set();
  const packages = new Set();
  let frontier = [...seedFiles];
  while (frontier.length > 0) {
    const batch = frontier.filter((file) => !visited.has(file));
    if (batch.length === 0) break;
    for (const file of batch) visited.add(file);
    frontier = stepImportFrontier(batch, visited, packages, trackedSet);
  }
  return packages;
}

function stepImportFrontier(batch, visited, packages, trackedSet) {
  const next = [];
  for (const [fromFile, specs] of Object.entries(scanRawSpecifiers(batch))) {
    for (const spec of specs) {
      const local = classifySpecifier(fromFile, spec, packages, trackedSet);
      if (local && !visited.has(local)) next.push(local);
    }
  }
  return next;
}

function classifySpecifier(fromFile, spec, packages, trackedSet) {
  if (spec.startsWith('.')) return resolveRelativeModule(fromFile, spec, trackedSet);
  const pkgName = packageNameFromSpecifier(spec);
  if (pkgName) packages.add(pkgName);
  return undefined;
}

function resolveRelativeModule(fromFile, spec, trackedSet) {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const stripped = joined.replace(/\.[cm]?jsx?$/u, '');
  const stems = stripped === joined ? [joined] : [joined, stripped];
  for (const stem of stems) {
    const found = findTrackedStem(stem, trackedSet);
    if (found) return found;
  }
  return undefined;
}

function findTrackedStem(stem, trackedSet) {
  for (const ext of SOURCE_EXTENSIONS) {
    if (trackedSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    if (ext && trackedSet.has(`${stem}/index${ext}`)) return `${stem}/index${ext}`;
  }
  return undefined;
}

function scanRawSpecifiers(files) {
  if (globalThis.Bun?.Transpiler) return scanFilesWithBun(files);
  const sub = evalInBun(`(${scanFilesWithBun})(JSON.parse(d))`, JSON.stringify(files));
  if (sub.status === 0) return JSON.parse(sub.stdout);
  return scanWithTypescript(files);
}

function scanFilesWithBun(fileList) {
  const localFs = require('node:fs');
  const ts = new Bun.Transpiler({ loader: 'ts' });
  const tsx = new Bun.Transpiler({ loader: 'tsx' });
  return Object.fromEntries(
    fileList.map((file) => {
      const raw = localFs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
      const code = raw.startsWith('#!') ? raw.slice(raw.indexOf('\n') + 1) : raw;
      return [file, (file.endsWith('x') ? tsx : ts).scanImports(code).map((imp) => imp.path)];
    })
  );
}

function scanWithTypescript(files) {
  try {
    const ts = require('typescript');
    return Object.fromEntries(
      files.map((file) => [
        file,
        ts.preProcessFile(readText(file), true, true).importedFiles.map((item) => item.fileName),
      ])
    );
  } catch {
    return {};
  }
}

function packageNameFromSpecifier(spec) {
  if (!spec || spec.startsWith('/') || spec.includes(':')) return undefined;
  const parts = spec.split('/');
  return spec.startsWith('@') ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined) : parts[0];
}

function isDevOnlyTool(name) {
  return (
    /^(?:@types|@tsconfig|@semantic-release|@anolilab|@vitest|@jest|@playwright|@biomejs)\//u.test(name) ||
    /^@willbooster\/(?:wb|wbfy|.*config.*)$/u.test(name) ||
    /^(?:typescript|lefthook|husky|semantic-release|build-ts|tsup|vite|esbuild|webpack)$/u.test(name) ||
    /(?:^|[-/])(?:eslint|oxlint|oxfmt|prettier|biome|vitest|jest|mocha|playwright|rolldown|rollup)(?:$|[-/])/u.test(
      name
    )
  );
}
