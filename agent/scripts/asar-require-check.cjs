// The child of asarRequireProblems (scripts/asar-closure.mjs): loads an extracted app.asar with Node's own resolution and
// prints one JSON report { problems: [...] } on stdout. Argument: the plan file { root, imports: [{from, spec}],
// packages: [{key, dir}] }. electron is a stub (no Electron here); every other module must resolve inside root: a module
// that is missing, or found outside the extracted tree (the build's node_modules, a global folder), is a problem.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// Node resolves module filenames through links. Compare with the same physical
// root (macOS temporary directories, for example, may come via /var).
const root = fs.realpathSync(plan.root);
const inside = file => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const problems = [];
const outside = new Set();

// A stub that answers any property, call or construction (electron-updater reads electron lazily, but never at load).
const stub = new Proxy(function electronStub() {}, { get: (target, key) => key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : stub, apply: () => stub, construct: () => stub });
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'electron' || request.startsWith('electron/')) return 'electron';
  const file = resolve.call(this, request, parent, isMain, options);
  if (path.isAbsolute(file) && !inside(file)) outside.add(`${request} (from ${parent?.filename ? path.relative(root, parent.filename) : '?'}) resolves outside the app.asar: ${file}`);
  return file;
};
require.cache.electron = { id: 'electron', filename: 'electron', loaded: true, exports: stub, children: [], paths: [] };

const run = (label, load) => {
  try { load(); } catch (error) { problems.push(`${label}: ${String(error && error.message || error).split(/\r?\n/)[0]}`); }
};
// What the app's main bundle imports by name (resolved from out/main, as the packaged app does), then each package of
// the production closure by its own folder (its main and everything it requires at load).
for (const { from, spec } of plan.imports) run(`out/main imports ${spec}`, () => Module.createRequire(from)(spec));
// A package with no entry point (no main, no index.js: types or data only) is checked by its presence alone.
const hasEntry = dir => { try { const main = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).main; return Boolean(main) || fs.existsSync(path.join(dir, 'index.js')); } catch { return true; } };
for (const { key, dir } of plan.packages) if (hasEntry(dir)) run(`${key} does not load`, () => require(dir));
problems.push(...outside);
process.stdout.write(JSON.stringify({ problems, imports: plan.imports.length, packages: plan.packages.length }));
