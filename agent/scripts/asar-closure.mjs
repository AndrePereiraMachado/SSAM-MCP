// The runtime dependencies of the packaged app (app 0.2.9). App 0.2.8 shipped an app.asar with electron-updater but without
// its dependencies (fs-extra, js-yaml, builder-util-runtime, ...): electron-builder's npm collector logged "cannot find path
// for dependency" for a node_modules that did not match package-lock.json, still exited 0, and the app died at start with
// "Cannot find module 'fs-extra'". scripts/build.mjs now stops the build on that whole family:
//   - builderOutputProblems: electron-builder said it could not place a dependency;
//   - nodeModulesProblems: before packaging, node_modules does not hold the production closure package-lock.json pins;
//   - asarClosureProblems: after packaging, an app.asar where an edge of that closure, resolved like Node does from where
//     electron-builder placed its requirer (it hoists its own way), does not reach a package of the lock version;
//   - asarRequireProblems: the extracted app.asar, loaded with Node's own resolution (the bundle's bare imports and every
//     package placed under its node_modules), finds every module inside the extracted tree (electron is the only stub).
// The closure is computed from package-lock.json (lockfile v2/v3 "packages"): the root's dependencies, optionalDependencies
// and non-optional peerDependencies, walked recursively and resolved like Node does (the nearest node_modules/<name> going
// up from the requiring package). devDependencies never enter it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinModules, createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// What electron-builder prints when its module collector cannot place a dependency (it still exits 0).
const BUILDER_MISSING = /cannot find path for dependency|cannot find module/i;

export function builderOutputProblems(text) {
  return String(text ?? '').split(/\r?\n/).filter(line => BUILDER_MISSING.test(line)).map(line => 'electron-builder: ' + line.trim());
}

// The key Node would load for `name` required from the package at key `from` ('' is the root) in a tree where has(key)
// says whether key/package.json exists: the nearest node_modules/<name> going up from the requiring package.
export function resolveUp(has, from, name) {
  let dir = from;
  for (;;) {
    const key = (dir ? dir + '/' : '') + 'node_modules/' + name;
    if (has(key)) return key;
    if (!dir) return null;
    const cut = dir.lastIndexOf('/node_modules/');
    dir = cut < 0 ? '' : dir.slice(0, cut);
  }
}

export function resolveLockKey(packages, from, name) {
  return resolveUp(key => Boolean(packages[key]), from, name);
}

const follow = (packages, key) => { const entry = packages[key] ?? {}; return entry.link && entry.resolved && packages[entry.resolved] ? packages[entry.resolved] : entry; };

function edgesOf(entry) {
  const edges = [];
  for (const name of Object.keys(entry.dependencies ?? {})) edges.push({ name, optional: false });
  for (const name of Object.keys(entry.optionalDependencies ?? {})) edges.push({ name, optional: true });
  // A peer is the host's to provide (electron itself is one, never packed): followed when the lock has it, never required.
  for (const name of Object.keys(entry.peerDependencies ?? {})) edges.push({ name, optional: true, peer: true });
  return edges;
}

// The production closure: [{ key, name, version, optional }] sorted by key, and the problems of the lockfile itself (a
// required dependency that no entry provides). optional: reached only through optional edges (it may be absent on this
// platform, e.g. fsevents on Windows).
export function lockClosure(lock) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== 'object') return { entries: [], problems: ['package-lock.json has no "packages" map (lockfileVersion 2 or 3 is needed)'] };
  const found = new Map(); const problems = [];
  const queue = [{ key: '', optional: false }];
  while (queue.length) {
    const { key: from, optional: fromOptional } = queue.shift();
    for (const edge of edgesOf(follow(packages, from))) {
      const key = resolveLockKey(packages, from, edge.name);
      if (!key) {
        if (!edge.optional && !fromOptional) problems.push(`package-lock.json: ${from || '(root)'} needs ${edge.name}, which no entry provides`);
        continue;
      }
      const target = follow(packages, key);
      if (edge.peer && (target.dev || target.devOptional)) continue;
      if (target.dev && !edge.optional && !fromOptional) problems.push(`package-lock.json: ${key} is marked dev but ${from || '(root)'} needs it at runtime`);
      const optional = fromOptional || edge.optional || Boolean(target.optional);
      const known = found.get(key);
      if (known && (known.optional === false || known.optional === optional)) continue;
      found.set(key, { key, name: edge.name, version: target.version ?? null, optional });
      queue.push({ key, optional });
    }
  }
  return { entries: [...found.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), problems };
}

// The closure as placed in a real tree (node_modules, or an app.asar, where electron-builder hoists the production tree
// its own way: electron-updater's nested semver lands at node_modules/semver): every edge of the lock, resolved in that
// tree like Node does from where its requirer was placed, must reach a package of the lock's version. has(key) and
// versionOf(key) read the tree; where names it in the problems.
export function placedClosureProblems(lock, { has, versionOf, where }) {
  const packages = lock?.packages ?? {};
  const problems = []; const seen = new Set();
  const queue = [{ lockKey: '', placed: '', optional: false }];
  while (queue.length) {
    const { lockKey, placed, optional: fromOptional } = queue.shift();
    for (const edge of edgesOf(follow(packages, lockKey))) {
      const lockTarget = resolveLockKey(packages, lockKey, edge.name);
      if (!lockTarget) continue; // lockClosure reports it
      const target = follow(packages, lockTarget);
      if (edge.peer && (target.dev || target.devOptional)) continue;
      const optional = fromOptional || edge.optional || Boolean(target.optional);
      const needer = placed || 'the app';
      const at = resolveUp(has, placed, edge.name);
      if (!at) { if (!optional) problems.push(`${where} lacks ${edge.name}@${target.version} (required by ${needer})`); continue; }
      const version = versionOf(at);
      if (target.version && version !== target.version) {
        if (!optional) problems.push(`${where}: ${edge.name} required by ${needer} resolves to ${at} ${version}, package-lock.json pins ${target.version}`);
        continue;
      }
      const id = lockTarget + '>' + at + '>' + optional;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push({ lockKey: lockTarget, placed: at, optional });
    }
  }
  return problems;
}

export function readLock(appDir) {
  return JSON.parse(fs.readFileSync(path.join(appDir, 'package-lock.json'), 'utf8'));
}

function versionAt(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).version ?? null; } catch { return undefined; }
}

// Before electron-builder: node_modules must hold the closure at the lock versions (a stale or hand-made node_modules is
// what made electron-builder drop the closure of 0.2.8). The fix is always `npm ci`.
export function nodeModulesProblems(appDir, lock = readLock(appDir)) {
  const manifest = key => path.join(appDir, ...key.split('/'), 'package.json');
  const problems = [...lockClosure(lock).problems, ...placedClosureProblems(lock, { has: key => fs.existsSync(manifest(key)), versionOf: key => versionAt(manifest(key)), where: 'node_modules' })];
  return problems.length ? [...problems, 'run `npm ci` in ' + appDir + ' (a clean install from package-lock.json) and build again'] : [];
}

// @electron/asar comes with electron-builder (a dev dependency of the app).
export function loadAsar(appDir) {
  return createRequire(path.join(appDir, 'package.json'))('@electron/asar');
}

const asarPath = file => String(file).replace(/\\/g, '/').replace(/^\/+/, '');

// After electron-builder: the app.asar holds the closure (each edge reaches a package of the lock version).
export function asarClosureProblems(asarFile, lock, asar) {
  const { entries, problems } = lockClosure(lock);
  if (!entries.length) problems.push('package-lock.json declares no runtime dependency: nothing to check (is this the app folder?)');
  const files = new Set(asar.listPackage(asarFile).map(asarPath));
  const versionOf = key => { try { return JSON.parse(asar.extractFile(asarFile, (key + '/package.json').split('/').join(path.sep)).toString('utf8')).version ?? null; } catch { return undefined; } };
  problems.push(...placedClosureProblems(lock, { has: key => files.has(key + '/package.json'), versionOf, where: path.basename(asarFile) }));
  return problems;
}

// The bare module specifiers of the built main bundle (out/main): what the app loads from node_modules at start.
export function bareImports(text) {
  const found = new Set();
  const patterns = [/\bfrom\s*["']([^"'\n]+)["']/g, /\bimport\s*["']([^"'\n]+)["']/g, /\bimport\(\s*["']([^"'\n]+)["']\s*\)/g, /\brequire\(\s*["']([^"'\n]+)["']\s*\)/g];
  for (const pattern of patterns) for (const match of String(text).matchAll(pattern)) found.add(match[1]);
  const builtins = new Set(builtinModules);
  return [...found].filter(spec => !/^(?:\.|\/|[a-z]+:)/i.test(spec) && !builtins.has(spec) && !builtins.has(spec.split('/')[0]) && spec !== 'electron' && !spec.startsWith('electron/')).sort();
}

// Every package folder under node_modules of an extracted tree (scoped and nested ones too): [{ key, dir }].
export function placedPackages(root) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) { walk(path.join(dir, entry.name), prefix + entry.name + '/'); continue; }
      const packageDir = path.join(dir, entry.name); const key = prefix + entry.name;
      if (fs.existsSync(path.join(packageDir, 'package.json'))) out.push({ key, dir: packageDir });
      walk(path.join(packageDir, 'node_modules'), key + '/node_modules/');
    }
  };
  walk(path.join(root, 'node_modules'), 'node_modules/');
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// The extracted app.asar loaded with Node's resolution, in a child process (scripts/asar-require-check.cjs): each bare
// import of out/main (from out/main) and each package placed under node_modules (by its folder). A module that is not found, or that
// resolves outside the extracted tree (the build's own node_modules, a global folder), is a problem. electron is stubbed.
export function asarRequireProblems(asarFile, lock, asar, { node = process.execPath, tmp = os.tmpdir() } = {}) {
  const root = fs.mkdtempSync(path.join(tmp, 'ssam-asar-check-'));
  try {
    asar.extractAll(asarFile, root);
    const mainDir = path.join(root, 'out', 'main');
    const bundles = fs.existsSync(mainDir) ? fs.readdirSync(mainDir).filter(n => /\.[cm]?js$/.test(n)).map(n => path.join(mainDir, n)) : [];
    const imports = [];
    for (const file of bundles) for (const spec of bareImports(fs.readFileSync(file, 'utf8'))) imports.push({ from: file, spec });
    const plan = { root, imports, packages: placedPackages(root) };
    const planFile = path.join(fs.mkdtempSync(path.join(tmp, 'ssam-asar-plan-')), 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    try {
      // The child runs outside the extracted tree (cwd tmp) with no NODE_PATH or NODE_OPTIONS: only the tree resolves.
      const env = { ...process.env }; delete env.NODE_PATH; delete env.NODE_OPTIONS;
      const child = spawnSync(node, [path.join(here, 'asar-require-check.cjs'), planFile], { cwd: tmp, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (child.status !== 0 && !child.stdout) return ['the app.asar require check did not run: ' + (child.error?.message ?? child.stderr ?? 'exit ' + child.status)];
      let report;
      try { report = JSON.parse(child.stdout); } catch { return ['the app.asar require check printed no report: ' + String(child.stdout).slice(0, 400) + String(child.stderr).slice(0, 400)]; }
      // A missing package is reported by asarClosureProblems; here, what fails to load or loads from outside.
      return report.problems;
    } finally { fs.rmSync(path.dirname(planFile), { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// The app.asar files electron-builder wrote under dist (win-unpacked/resources, mac*/SSAM Agent.app/Contents/Resources).
export function findAsars(dist, depth = 5) {
  const out = [];
  const walk = (dir, left) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'app.asar') out.push(file);
      else if (entry.isDirectory() && left > 0 && !entry.name.endsWith('.asar.unpacked') && entry.name !== 'pack') walk(file, left - 1);
    }
  };
  walk(dist, depth);
  return out.sort();
}

// The whole post-packaging check of one build: every app.asar under dist has the closure and loads it.
export function checkPackagedDependencies(dist, appDir, { lock = readLock(appDir), asar = loadAsar(appDir), log = console.log } = {}) {
  const asars = findAsars(dist);
  const problems = asars.length ? [] : ['no app.asar under ' + dist];
  const { entries } = lockClosure(lock);
  for (const file of asars) {
    const found = [...asarClosureProblems(file, lock, asar), ...asarRequireProblems(file, lock, asar)];
    problems.push(...found.map(p => path.relative(dist, file) + ': ' + p));
    if (!found.length) log(`dependencies: ${path.relative(dist, file)} holds and loads the ${entries.length} runtime packages of package-lock.json (${entries.map(e => e.name).join(' ')})`);
  }
  return problems;
}
