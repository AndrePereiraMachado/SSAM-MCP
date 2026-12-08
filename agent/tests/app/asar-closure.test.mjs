// App 0.2.9: the runtime dependencies of the packaged app. 0.2.8 shipped an app.asar with electron-updater and semver only
// (electron-builder logged "cannot find path for dependency" for a node_modules that did not match package-lock.json, and
// exited 0); the app died at start with "Cannot find module 'fs-extra'". scripts/asar-closure.mjs computes the production
// closure from package-lock.json and scripts/build.mjs stops on the builder's message, on a node_modules without the closure,
// and on an app.asar that lacks it or cannot load it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { lockClosure, resolveLockKey, builderOutputProblems, nodeModulesProblems, asarClosureProblems, asarRequireProblems, bareImports, findAsars, checkPackagedDependencies, loadAsar } from '../../scripts/asar-closure.mjs';
import { pathProblem } from '../../scripts/build.mjs';

const app = path.resolve(import.meta.dirname, '../..');
const asar = loadAsar(app);
const realLock = JSON.parse(fs.readFileSync(path.join(app, 'package-lock.json'), 'utf8'));

// The line electron-builder 26.15.3 printed for 0.2.8 (C:\t\r5\agent-028\logs\build-app.log:40).
const LINE_028 = '  • cannot find path for dependency  dependencies=["builder-util-runtime@undefined","fs-extra@undefined","js-yaml@undefined","lazy-val@undefined","lodash.escaperegexp@undefined","lodash.isequal@undefined","tiny-typed-emitter@undefined"]';

// A lock with nesting: a needs b@2 (nested under a) and c; c needs b@1 (hoisted); d is dev; e is an optional dep absent
// from the lock (another platform); p is a peer of c that only the dev tree has (like electron).
const LOCK = {
  lockfileVersion: 3,
  packages: {
    '': { name: 'x', version: '1.0.0', dependencies: { a: '1' }, optionalDependencies: { e: '1' }, devDependencies: { d: '1' } },
    'node_modules/a': { version: '1.0.0', dependencies: { b: '2', c: '1' } },
    'node_modules/a/node_modules/b': { version: '2.0.0' },
    'node_modules/b': { version: '1.0.0' },
    'node_modules/c': { version: '1.0.0', dependencies: { b: '1' }, peerDependencies: { p: '1' } },
    'node_modules/d': { version: '1.0.0', dev: true },
    'node_modules/p': { version: '1.0.0', dev: true },
  },
};

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function write(root, rel, text) { const file = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
// A package folder: package.json (name, version, main) and an index.js that requires its dependencies.
function pkg(root, key, version, requires = []) {
  write(root, key + '/package.json', JSON.stringify({ name: key.split('node_modules/').pop(), version, main: 'index.js' }));
  write(root, key + '/index.js', requires.map(name => `require(${JSON.stringify(name)});`).join('\n') + '\nmodule.exports = 1;\n');
}
function appTree(root, { withoutHoistedB = false } = {}) {
  write(root, 'package.json', JSON.stringify({ name: 'x', version: '1.0.0', main: 'out/main/index.js' }));
  write(root, 'out/main/index.js', 'import a from "a";\nimport { app } from "electron";\nimport fs from "node:fs";\nimport "./chunk.js";\nexport default a;\n');
  pkg(root, 'node_modules/a', '1.0.0', ['b', 'c']);
  pkg(root, 'node_modules/a/node_modules/b', '2.0.0');
  if (!withoutHoistedB) pkg(root, 'node_modules/b', '1.0.0');
  pkg(root, 'node_modules/c', '1.0.0', ['b', 'electron']);
}
async function packAsar(root) {
  const out = path.join(tmp('ssam-asar-out-'), 'app.asar');
  // createPackage requests the stream's end before its writes have drained.
  // Wait for the packer process to exit before inspecting the archive bytes.
  const entry = createRequire(import.meta.url).resolve('@electron/asar');
  const result = spawnSync(process.execPath, ['-e',
    'require(process.argv[1]).createPackage(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; })',
    entry, root, out], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return out;
}

test('the closure follows Node resolution: nested before hoisted, dev and missing optional out, peers never required', () => {
  const { entries, problems } = lockClosure(LOCK);
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map(e => `${e.key}@${e.version}`), ['node_modules/a@1.0.0', 'node_modules/a/node_modules/b@2.0.0', 'node_modules/b@1.0.0', 'node_modules/c@1.0.0']);
  assert.equal(resolveLockKey(LOCK.packages, 'node_modules/a', 'b'), 'node_modules/a/node_modules/b');
  assert.equal(resolveLockKey(LOCK.packages, 'node_modules/c', 'b'), 'node_modules/b');
  assert.equal(resolveLockKey(LOCK.packages, 'node_modules/a/node_modules/b', 'c'), 'node_modules/c');
  const broken = structuredClone(LOCK); delete broken.packages['node_modules/b'];
  assert.match(lockClosure(broken).problems.join('\n'), /node_modules\/c needs b, which no entry provides/);
});

test('the real package-lock.json: electron-updater and its whole closure (what the Mac CI build packs)', () => {
  const { entries, problems } = lockClosure(realLock);
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map(e => e.name).sort(), ['argparse', 'builder-util-runtime', 'debug', 'electron-updater', 'fs-extra', 'graceful-fs', 'js-yaml', 'jsonfile', 'lazy-val', 'lodash.escaperegexp', 'lodash.isequal', 'ms', 'sax', 'semver', 'tiny-typed-emitter', 'universalify']);
  assert.ok(entries.some(e => e.key === 'node_modules/electron-updater/node_modules/semver'), 'the nested semver of electron-updater');
  assert.ok(!entries.some(e => /electron-builder|electron$|vite|react/.test(e.key)), 'no dev dependency');
});

test('electron-builder output: the 0.2.8 line is a build failure; a clean log is not', () => {
  assert.equal(builderOutputProblems(LINE_028).length, 1);
  assert.match(builderOutputProblems('a\n' + LINE_028 + '\nb')[0], /fs-extra@undefined/);
  assert.deepEqual(builderOutputProblems('  • packaging       platform=win32 arch=x64\n  • building        target=nsis'), []);
});

test('node_modules must hold the closure at the lock versions before packaging', () => {
  const root = tmp('ssam-nm-');
  try {
    appTree(root);
    assert.deepEqual(nodeModulesProblems(root, LOCK), []);
    fs.rmSync(path.join(root, 'node_modules', 'b'), { recursive: true });
    const missing = nodeModulesProblems(root, LOCK).join('\n');
    assert.match(missing, /node_modules lacks b@1\.0\.0 \(required by node_modules\/c\)/);
    assert.match(missing, /npm ci/);
    pkg(root, 'node_modules/b', '1.0.0');
    write(root, 'node_modules/c/package.json', JSON.stringify({ name: 'c', version: '0.9.0' }));
    assert.match(nodeModulesProblems(root, LOCK).join('\n'), /c required by node_modules\/a resolves to node_modules\/c 0\.9\.0, package-lock\.json pins 1\.0\.0/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the bare imports of the main bundle: packages only, never built-ins, relative files or electron', () => {
  assert.deepEqual(bareImports('import a from "a";\nimport x from "electron";\nimport "node:fs";\nimport p from "path";\nimport("./c.js");\nconst u = require("electron-updater");\nimport s from "@scope/pkg/sub";'), ['@scope/pkg/sub', 'a', 'electron-updater']);
});

test('a whole app.asar passes; the 0.2.8 shape (a dependency of a dependency left out) fails both checks', async () => {
  const good = tmp('ssam-app-good-'); const bad = tmp('ssam-app-bad-');
  try {
    appTree(good);
    const goodAsar = await packAsar(good);
    assert.deepEqual(asarClosureProblems(goodAsar, LOCK, asar), []);
    assert.deepEqual(asarRequireProblems(goodAsar, LOCK, asar), []);
    const dist = path.dirname(goodAsar);
    assert.deepEqual(findAsars(dist), [goodAsar]);
    assert.deepEqual(checkPackagedDependencies(dist, app, { lock: LOCK, asar, log: () => {} }), []);

    appTree(bad, { withoutHoistedB: true });
    const badAsar = await packAsar(bad);
    assert.match(asarClosureProblems(badAsar, LOCK, asar).join('\n'), /app\.asar lacks b@1\.0\.0 \(required by node_modules\/c\)/);
    const loads = asarRequireProblems(badAsar, LOCK, asar).join('\n');
    assert.match(loads, /Cannot find module 'b'/, 'Node resolution inside the extracted tree finds what the app would not');
    assert.match(checkPackagedDependencies(path.dirname(badAsar), app, { lock: LOCK, asar, log: () => {} }).join('\n'), /lacks b@1\.0\.0/);
    for (const file of [goodAsar, badAsar]) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  } finally { for (const dir of [good, bad]) fs.rmSync(dir, { recursive: true, force: true }); }
});

// What electron-builder 26 does with electron-updater's nested semver (package-lock.json keeps it under
// node_modules/electron-updater/node_modules because a dev package holds another semver at the root): the production tree is
// hoisted, semver lands at node_modules/semver. Node still resolves it from electron-updater, so it passes; the wrong
// version at that place does not.
const HOIST_LOCK = {
  lockfileVersion: 3,
  packages: {
    '': { name: 'x', version: '1.0.0', dependencies: { a: '1' }, devDependencies: { b: '1' } },
    'node_modules/a': { version: '1.0.0', dependencies: { b: '2' } },
    'node_modules/a/node_modules/b': { version: '2.0.0' },
    'node_modules/b': { version: '1.0.0', dev: true },
  },
};
test('a production tree hoisted by electron-builder passes when Node reaches the lock version, fails otherwise', async () => {
  const hoisted = tmp('ssam-app-hoist-'); const wrong = tmp('ssam-app-wrong-');
  try {
    for (const [root, version] of [[hoisted, '2.0.0'], [wrong, '1.0.0']]) {
      write(root, 'package.json', JSON.stringify({ name: 'x', version: '1.0.0' }));
      pkg(root, 'node_modules/a', '1.0.0', ['b']);
      pkg(root, 'node_modules/b', version);
    }
    const okAsar = await packAsar(hoisted); const badAsar = await packAsar(wrong);
    assert.deepEqual(asarClosureProblems(okAsar, HOIST_LOCK, asar), []);
    assert.deepEqual(asarRequireProblems(okAsar, HOIST_LOCK, asar), []);
    assert.match(asarClosureProblems(badAsar, HOIST_LOCK, asar).join('\n'), /b required by node_modules\/a resolves to node_modules\/b 1\.0\.0, package-lock\.json pins 2\.0\.0/);
    for (const file of [okAsar, badAsar]) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  } finally { for (const dir of [hoisted, wrong]) fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a dist without any app.asar is a problem, not a pass', () => {
  const dist = tmp('ssam-dist-empty-');
  try { assert.match(checkPackagedDependencies(dist, app, { lock: LOCK, asar, log: () => {} }).join('\n'), /no app\.asar/); }
  finally { fs.rmSync(dist, { recursive: true, force: true }); }
});

test('a Windows PATH over 8191 characters is refused (cmd.exe would see none)', () => {
  assert.match(pathProblem({ PATH: 'x'.repeat(8192) }, 'win32'), /8192 characters/);
  assert.equal(pathProblem({ PATH: 'x'.repeat(8191) }, 'win32'), null);
  assert.equal(pathProblem({ PATH: 'x'.repeat(9000) }, 'darwin'), null);
});
