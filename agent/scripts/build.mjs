// The installers of the app: the agent pack of the platform put in pack/ (extracted from the ZIP or tar.gz
// scripts/agent-pack.ps1 made, or copied from a folder), checked against its pack.json, then electron-builder over
// electron-builder.yml with the owner's update server as the publish URL (written to resources/app-update.yml, which
// the app reads at start).
//   node scripts/build.mjs --platform win|mac --pack <ssam-agent.zip | ssam-agent-mac.tar.gz | folder>
//                          [--update-url https://...] [--no-updates] [--pack-only]
//   Without --update-url the build publishes to https://dist.ssam.pro/u/ssam-agent (the owner's update server).
//   Windows release (app 0.2.8): --trust-public-key <the owner Ed25519 public key PEM> (the vigia vault's manifest key, printed
//   once by server/deploy/vigia/set-secrets.ps1): the build input of the only trust anchor. The native core must have been
//   built with the same key (scripts/build-native.mjs --trust-public-key; the gate compares them), and the app's main bundle
//   pins it for its own updates (update-trust.mjs): no Authenticode signature, an update installs only with the owner's
//   signed statement next to its installer (scripts/sign-windows-update.ps1, after this build, before publishing).
//   The legacy Authenticode release (app 0.2.0, scripts/windows-release.mjs) still exists: --cert-sha1 <thumbprint>
//   --publisher-name <subject CN> [--timestamp-url <url>] (or SSAM_WIN_CERT_SHA1, SSAM_WIN_PUBLISHER_NAME,
//   SSAM_WIN_TIMESTAMP_URL), on top of --trust-public-key. --test-unsigned: the owner's own test app (no signature, no trust
//   anchors, no updates, bridgeOffer false), never
//   published; on macOS too (ad-hoc sealed, never notarized: build/mac-022-native). --dry-run: everything up to
//   electron-builder, then prints its configuration and arguments.
//   SSAM_UPDATE_URL in the environment stands for --update-url. --pack-only stops after pack/ is ready.
//   App 0.2.9 (0.2.8 shipped without fs-extra and died at start): the build stops when node_modules does not hold the
//   production closure of package-lock.json (run `npm ci`), when electron-builder logs "cannot find path for dependency",
//   and when an app.asar lacks a package of that closure or cannot load it from inside itself (scripts/asar-closure.mjs).
// A macOS build (DMG, ZIP for the updater, signing) only runs on a Mac; a Windows build runs on Windows (or on
// Linux with wine, which this script does not set up).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractZip } from './zip.mjs';
import { verifyPack } from '../src/main/core/pack-sync.mjs';
import { updateUrlProblem } from '../src/main/core/settings.mjs';
import { stageNativePack } from './native-pack.mjs';
import { assertBridgeTrust, readTrustPublicKey, spkiBase64 } from './bridge-trust-gate.mjs';
import { signingOf, signingConfig, testUnsignedConfig, updaterConfigProblems, signNative, signerThumbprint, signerSubject, publisherMatches, signPackExecutables, packExecutables } from './windows-release.mjs';
import { publisherNames } from '../src/main/core/update-model.mjs';
import { packProblems } from './pack-pins.mjs';
import { createHash } from 'node:crypto';
import { builderOutputProblems, nodeModulesProblems, checkPackagedDependencies } from './asar-closure.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..');
// The owner's update server (the publish url of electron-builder.yml); --update-url or SSAM_UPDATE_URL replace it.
export const DEFAULT_UPDATE_URL = 'https://dist.ssam.pro/u/ssam-agent';

export function parse(argv) {
  const options = { platform: null, pack: null, updateUrl: process.env.SSAM_UPDATE_URL ?? DEFAULT_UPDATE_URL, noUpdates: false, packOnly: false, notarize: false, testUnsigned: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--no-updates') { options.noUpdates = true; continue; }
    if (name === '--pack-only') { options.packOnly = true; continue; }
    if (name === '--bundled-bridges-only') { options.bundledBridgesOnly = true; continue; }
    if (name === '--test-unsigned') { options.testUnsigned = true; continue; }
    if (name === '--dry-run') { options.dryRun = true; continue; }
    // macOS only: notarize with APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID (electron-builder reads them).
    if (name === '--notarize') { options.notarize = true; continue; }
    if (!['--platform', '--pack', '--update-url', '--native', '--trust-public-key', '--bridge-public-key', '--cert-sha1', '--publisher-name', '--timestamp-url'].includes(name)) throw new Error('unknown option: ' + name);
    if (i + 1 >= argv.length) throw new Error('missing the value of ' + name);
    const value = argv[++i];
    if (name === '--platform') options.platform = value;
    if (name === '--pack') options.pack = value;
    if (name === '--native') options.native = value;
    // --bridge-public-key is the older name of --trust-public-key (one key: the bridges and the Windows updates).
    if (name === '--bridge-public-key' || name === '--trust-public-key') options.bridgePublicKey = value;
    if (name === '--update-url') options.updateUrl = value;
    if (name === '--cert-sha1') options.certSha1 = value;
    if (name === '--publisher-name') options.publisherName = value;
    if (name === '--timestamp-url') options.timestampUrl = value;
  }
  if (!['win', 'mac'].includes(options.platform)) throw new Error('use --platform win or --platform mac');
  if (options.platform === 'win' && !options.native) throw new Error('Windows app builds require --native <qualified ssam-agent.exe>.');
  if (options.bundledBridgesOnly) {
    if (options.platform !== 'mac' || !options.notarize || !options.native || options.testUnsigned || options.packOnly)
      throw new Error('--bundled-bridges-only requires a notarized native Mac release');
    if (options.certSha1 || options.publisherName || options.bridgePublicKey)
      throw new Error('--bundled-bridges-only takes no Windows or remote bridge identity');
    options.noUpdates = true;
  }
  if (options.testUnsigned) {
    if (options.certSha1 || options.publisherName) throw new Error('--test-unsigned takes no signing certificate');
    if (options.notarize) throw new Error('--test-unsigned is never notarized');
    options.noUpdates = true;
  } else if (options.platform === 'win' && !options.packOnly) {
    // App 0.2.8: a Windows app that reaches customers is never Authenticode-signed; it pins the owner's Ed25519 key, which
    // proves its bridges and its updates. The legacy signed release (a certificate given) keeps its publisher check on top.
    if (!options.bridgePublicKey)
      throw new Error('A Windows release needs --trust-public-key <the owner Ed25519 public key PEM> (printed by set-secrets.ps1 of the vigia). For the unsigned test app use --test-unsigned.');
    if (options.certSha1 || options.publisherName || process.env.SSAM_WIN_CERT_SHA1 || process.env.SSAM_WIN_PUBLISHER_NAME) {
      const signing = signingOf(options);
      if (!signing.ok) throw new Error(signing.problem);
      options.signing = signing;
    } else options.ed25519Release = true;
  }
  if (!options.packOnly && !options.noUpdates) {
    if (!options.updateUrl) throw new Error('give the update server with --update-url https://... (or SSAM_UPDATE_URL), or pass --no-updates for a build that never updates itself');
    const problem = updateUrlProblem(options.updateUrl);
    if (problem) throw new Error(problem);
  }
  return options;
}

function copyFolder(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name); const target = path.join(to, entry.name);
    if (entry.isDirectory()) { fs.mkdirSync(target, { recursive: true }); copyFolder(source, target); }
    else if (entry.isFile()) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target); }
  }
}

// The render worker of screen.render is this app's own executable started with --ssam-render-worker
// (src/main/render/worker.mjs). pack.json names it relative to the pack, which electron-builder puts in resources/pack:
// Windows <install>/resources/pack -> ../../SSAM Agent.exe; macOS SSAM Agent.app/Contents/Resources/pack ->
// ../../MacOS/SSAM Agent. The agent takes it only inside the installation (agent/lib/render.mjs, RenderKinds.cs).
export function rendererFor(platform, electron = electronVersion()) {
  return { kind: 'electron-worker', protocol: 1, path: platform === 'mac' ? '../../MacOS/SSAM Agent' : '../../SSAM Agent.exe', ...(electron ? { electron } : {}) };
}
export function electronVersion(appDir = app) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', 'electron', 'package.json'), 'utf8')).version ?? null; } catch { return null; }
}
// pack.json of the staged pack with its renderer (pack.json is not one of its own files: the integrity list is unchanged).
export function withRenderer(packDir, platform, electron = electronVersion()) {
  const file = path.join(packDir, 'pack.json');
  const pack = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const next = { ...pack, renderer: rendererFor(platform, electron), privateDialog: rendererFor(platform, electron) };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// pack/ filled from the source and checked; returns the pack.json.
export async function preparePack(source, platform, packDir = path.join(app, 'pack')) {
  if (source) {
    fs.rmSync(packDir, { recursive: true, force: true });
    fs.mkdirSync(packDir, { recursive: true });
    const stat = fs.statSync(source);
    if (stat.isDirectory()) copyFolder(source, packDir);
    else if (/\.zip$/i.test(source)) extractZip(source, packDir);
    else if (/\.tar\.gz$/i.test(source)) { const { extractTarGz } = await import(pathToFileURL(path.join(here, 'tar-gz.mjs')).href); extractTarGz(source, packDir); }
    else throw new Error('the pack must be a .zip, a .tar.gz or a folder: ' + source);
  }
  const check = verifyPack(packDir);
  if (!check.ok) throw new Error('the pack is not whole: ' + check.detail);
  const packPlatform = check.pack.platform === 'darwin' ? 'mac' : 'win';
  if (packPlatform !== platform) throw new Error(`the pack is for ${packPlatform}, not ${platform}`);
  if (check.pack.lanes?.includes('odc') && !/^v(?:9[8-9]|[1-9]\d{2,})$/.test(check.pack.odcBridge ?? ''))
    throw new Error('the installed runtime requires ODC bridge v98 or newer with the agent data-root protocol');
  if (check.pack.files.some(file => /^agent\/node\//.test(String(file.path)))) throw new Error('the pack carries a Node (agent/node): build it with -NoNode, the app runs the agent on its own Node');
  return check.pack;
}

// --bundled-bridges-only is a signed Mac build with remote bridge installation and updates disabled.
// A command on PATH (with the PATHEXT extensions on Windows), as electron-builder looks it up; null when absent.
export function findOnPath(name, env = process.env, platform = process.platform) {
  const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? String(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) for (const ext of exts) { const file = path.join(dir, name + ext); if (fs.existsSync(file)) return file; }
  return null;
}

// pack.json of the staged pack with bridgeOffer false (the unsigned test app; pack.json is not in its own integrity list).
export function withoutOffers(packDir) {
  const file = path.join(packDir, 'pack.json');
  const next = { ...JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), bridgeOffer: false };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// After electron-builder: the pack the app will run, the updater configuration and the signatures. A build whose installed
// pack the app would refuse (verifyPack) or whose pins do not match their files (review M3), a release that would not verify
// its updates, an installer not signed by the release certificate, or a publisherName the updater would never match with
// the real signer (review M1: every update would then fail), stops here.
export function checkWindowsOutput(dist, options, { thumbprint = signerThumbprint, subject = signerSubject, pack = packProblems } = {}) {
  const unpacked = path.join(dist, 'win-unpacked');
  const problems = pack(path.join(unpacked, 'resources', 'pack')).map(problem => 'resources/pack: ' + problem);
  const yml = path.join(unpacked, 'resources', 'app-update.yml');
  const text = fs.existsSync(yml) ? fs.readFileSync(yml, 'utf8') : null;
  if (options.testUnsigned || options.noUpdates) {
    if (text !== null) problems.push('a build without updates must not carry resources/app-update.yml');
  } else {
    problems.push(...updaterConfigProblems(text, { url: options.updateUrl.replace(/\/+$/, ''), publisherName: options.signing?.publisherName }));
    // The unsigned Ed25519 release: a publisherName would make electron-updater refuse every (unsigned) update.
    if (!options.signing && text !== null && publisherNames(text).length) problems.push('app-update.yml names a publisherName, but this release is not Authenticode-signed: every update would be refused');
    if (!fs.existsSync(path.join(dist, 'latest.yml'))) problems.push('dist/latest.yml is missing: the feed would have nothing to announce');
    if (options.signing) {
      const installers = fs.readdirSync(dist).filter(n => /-setup\.exe$/.test(n)).map(n => path.join(dist, n));
      for (const file of [path.join(unpacked, 'SSAM Agent.exe'), ...installers])
        if (thumbprint(file) !== options.signing.certSha1) problems.push(path.basename(file) + ' is not signed by certificate ' + options.signing.certSha1);
      for (const file of installers) {
        const signer = subject(file);
        if (!publisherMatches(options.signing.publisherName, signer))
          problems.push(`publisherName "${options.signing.publisherName}" does not match the signer of ${path.basename(file)} ("${signer ?? 'unknown'}"): the updater would refuse every update`);
      }
    }
  }
  if (problems.length) throw new Error('the Windows build is not releasable: ' + problems.join('; '));
  console.log('pack: resources/pack is whole and every pin matches its file');
  if (!options.testUnsigned && !options.noUpdates)
    console.log('updater: app-update.yml names ' + options.updateUrl + (options.signing ? ' and requires publisher ' + options.signing.publisherName : '')
      + '; every update needs the signed statement next to its installer (scripts/sign-windows-update.ps1 before publishing)');
}

// The update key the main bundle pins (update-trust.mjs): the build input on a Windows build that updates itself, else none.
export function updateSpkiFor(options, readKey = readTrustPublicKey) {
  return options.platform === 'win' && !options.noUpdates && !options.testUnsigned && options.bridgePublicKey ? spkiBase64(readKey(options.bridgePublicKey)) : '';
}
// The built main bundle must pin exactly that key (or none): a stale or missing define would ship an app that never updates,
// or one that trusts another key.
export function mainBundleKeyProblem(bundleText, spki) {
  const found = [...new Set(String(bundleText).match(/MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=/g) ?? [])];
  if (spki ? found.length !== 1 || found[0] !== spki : found.length !== 0) return 'out/main pins ' + (found.length ? found.length + ' other key(s)' : 'no update key') + (spki ? ', not the build input' : ', but this build takes none');
  return null;
}

// cmd.exe sees no PATH at all when it is longer than 8191 characters: every npm script and electron-builder's `npm list`
// (through npm.cmd) then fail to find node or npm, and the module collector silently drops dependencies.
export function pathProblem(env = process.env, platform = process.platform) {
  const value = String(env.PATH ?? env.Path ?? '');
  return platform === 'win32' && value.length > 8191 ? `PATH is ${value.length} characters; cmd.exe ignores a PATH over 8191, so npm and electron-builder cannot run node or npm: build with a shorter PATH (e.g. C:\\Program Files\\nodejs;C:\\WINDOWS\\system32;C:\\WINDOWS)` : null;
}

// A child whose output goes to this console as it comes and is also kept (electron-builder logs a dropped dependency and
// still exits 0: the text is the only evidence).
export function runTee(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', chunk => { chunks.push(chunk); process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { chunks.push(chunk); process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', status => resolve({ status, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

async function main() {
  const options = parse(process.argv.slice(2));
  // The native core is signed first (its hash goes into pack.json), then its trust anchors are checked. The unsigned test
  // app has no anchors: its agent never takes a bridge offer (bridgeOffer false).
  if (options.signing && !options.dryRun) options.native = signNative(options.native, options.signing, path.join(app, '.local/build/native-signed-' + Date.now()));
  if (!options.testUnsigned && !options.bundledBridgesOnly) assertBridgeTrust({ nativeExecutable: options.native, publicKeyFile: options.bridgePublicKey });
  const updateSpki = updateSpkiFor(options);
  if (options.notarize) {
    if (options.platform !== 'mac' || process.platform !== 'darwin' || !options.native)
      throw new Error('Notarized releases require a native executable and a Mac build host.');
    for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'])
      if (!process.env[name]) throw new Error('Signed release credentials missing: ' + name);
    // Sign before computing the pack hashes. Signing after staging invalidates
    // the native file hash checked by the supervisor at every launch.
    const signature = spawnSync('/usr/bin/codesign', ['--verify', '--strict', options.native], { encoding: 'utf8' });
    if (signature.status !== 0) throw new Error('Sign the native executable before staging the notarized release.');
    const details = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', options.native], { encoding: 'utf8' });
    const signing = (details.stdout ?? '') + (details.stderr ?? '');
    if (details.status !== 0 || !signing.includes('Authority=Developer ID Application:')
      || !signing.split(/\r?\n/).includes('TeamIdentifier=' + process.env.APPLE_TEAM_ID) || !signing.includes('(runtime)'))
      throw new Error('The native executable needs hardened runtime and Developer ID signing for the configured Apple team.');
  }
  let pack = await preparePack(options.pack, options.platform);
  // A release signs the pack's executables before their hashes are final (electron-builder must not sign them later).
  if (options.signing && !options.dryRun) signPackExecutables(path.join(app, 'pack'), options.signing, { sha256: bytes => createHash('sha256').update(bytes).digest('hex') });
  if (options.native) {
    const destination = path.join(app, 'pack-native-' + Date.now());
    pack = stageNativePack(path.join(app, 'pack'), options.native, destination);
    const target = path.join(app, 'pack');
    // Both paths are fixed children of this application workspace.
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(destination, target);
  }
  if (options.platform === 'win' && !pack.nativeCore) throw new Error('Windows app builds require --native <qualified ssam-agent.exe>.');
  if (options.platform === 'mac' && !pack.nativeCore) throw new Error('Mac app builds require --native <ssam-agent> to provide the private Keychain helper. Build the native core on the target Mac first.');
  pack = withRenderer(path.join(app, 'pack'), options.platform);
  if (options.testUnsigned || options.bundledBridgesOnly) pack = withoutOffers(path.join(app, 'pack'));
  console.log(`pack ${pack.id} ready in pack/ (${pack.files.length} files, lanes ${(pack.lanes ?? []).join(',')}, ODC bridge ${pack.odcBridge ?? '-'}, Service Studio ${pack.o11BuiltFor ?? '-'})`);
  if (options.packOnly) return;
  if (options.platform === 'mac' && process.platform !== 'darwin') throw new Error('a macOS build (DMG, ZIP, signing) only runs on a Mac');
  if (options.platform === 'win' && process.platform === 'darwin') throw new Error('build the Windows installer on Windows');
  // electron-builder lists the production dependencies with `npm list --json` (package-lock.json): without npm on PATH it
  // fails later with "No JSON content found in output".
  if (!findOnPath('npm')) throw new Error('electron-builder needs npm on PATH (it lists the production dependencies with npm list); install Node.js with npm');
  const longPath = pathProblem();
  if (longPath) throw new Error(longPath);
  // App 0.2.8 shipped without fs-extra: node_modules did not match package-lock.json and electron-builder dropped the
  // closure of electron-updater. The production closure of the lock must be in node_modules before packaging.
  const modules = nodeModulesProblems(app);
  if (modules.length) throw new Error('node_modules does not hold the production dependencies of package-lock.json: ' + modules.join('; '));
  // electron-vite first: src/ -> out/ (main, preload, the React panel), what electron-builder packs.
  // The update key goes to this child only, explicitly (empty when the build takes none), never from the parent environment.
  const vite = spawnSync(process.execPath, [path.join(app, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build'], { cwd: app, stdio: 'inherit', env: { ...process.env, SSAM_BUILD_UPDATE_SPKI: updateSpki } });
  if (vite.status !== 0) throw new Error('electron-vite build failed with code ' + vite.status);
  const bundleProblem = mainBundleKeyProblem(fs.readdirSync(path.join(app, 'out', 'main')).filter(n => /\.m?js$/.test(n)).map(n => fs.readFileSync(path.join(app, 'out', 'main', n), 'utf8')).join('\n'), updateSpki);
  if (bundleProblem) throw new Error('the main bundle does not pin the update key of the build input: ' + bundleProblem);
  const cli = path.join(app, 'node_modules', 'electron-builder', 'cli.js');
  let config = 'electron-builder.yml';
  const nativeMac = options.platform === 'mac' && pack.nativeCore;
  if (nativeMac && pack.nativeCore.arch !== process.arch) throw new Error('Build the installer on the native core target architecture.');
  if (options.noUpdates || nativeMac || options.signing || options.testUnsigned || options.ed25519Release) {
    // The CLI treats -c.publish=null as the string provider "null". A JSON
    // configuration preserves a real null and produces an offline test build.
    config = path.join(app, '.local/build/installer-config.json');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ extends: path.join(app, 'electron-builder.yml'), ...(options.noUpdates ? { publish: null } : {}),
      ...(options.signing ? signingConfig(options.signing, packExecutables(pack)) : {}), ...(options.testUnsigned ? testUnsignedConfig() : {}),
      // The Ed25519 release: never Authenticode-signed (no publisherName in app-update.yml: electron-updater would refuse it).
      ...(options.ed25519Release ? { forceCodeSigning: false } : {}),
      ...(options.notarize ? { forceCodeSigning: true, dmg: { sign: true } } : {}),
      ...(nativeMac ? { mac: { target: [{ target: 'dmg', arch: [process.arch] }, { target: 'zip', arch: [process.arch] }],
        // Ad-hoc sealing needs no Apple certificate and keeps ARM64 code valid.
        // The native core is already sealed before its manifest hash is recorded.
        ...(!options.notarize ? { identity: '-', hardenedRuntime: false } : {}),
        ...(options.testUnsigned ? { artifactName: '${name}-${version}-test-unsigned-${os}-${arch}.${ext}' } : {}),
        signIgnore: ['Contents/Resources/pack/native/ssam-agent$'] } } : {}) }));
  }
  // Explicit CLI target names bypass merged YAML target arrays. Otherwise the
  // parent config can add an Intel installer containing an ARM-only core.
  const args = [cli, ...(nativeMac ? ['--mac', 'dmg', 'zip', '--' + process.arch] : [options.platform === 'win' ? '--win' : '--mac']), '--publish', 'never', '--config', config];
  if (!options.noUpdates) args.push('-c.publish.provider=generic', `-c.publish.url=${options.updateUrl.replace(/\/+$/, '')}`, '-c.publish.channel=latest');
  if (options.notarize) {
    for (const name of ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) if (!process.env[name]) throw new Error(`--notarize needs ${name} in the environment`);
    args.push('-c.mac.notarize=true');
  }
  console.log('electron-builder ' + args.slice(1).join(' '));
  if (options.dryRun) { console.log('dry-run config ' + fs.readFileSync(config, 'utf8')); return; }
  const result = await runTee(process.execPath, args, { cwd: app, env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY ?? 'false' } });
  if (result.status !== 0) throw new Error('electron-builder failed with code ' + result.status);
  const dropped = builderOutputProblems(result.output);
  if (dropped.length) throw new Error('electron-builder did not pack every runtime dependency (it exits 0 anyway): ' + dropped.join('; '));
  const dist = path.join(app, 'dist');
  const files = fs.readdirSync(dist).filter(name => /\.(exe|dmg|zip|yml|blockmap)$/.test(name));
  console.log('dist: ' + files.join(', '));
  // Every app.asar holds the whole production closure of package-lock.json at its versions, and loads it with Node's own
  // resolution inside the extracted archive (the check that would have stopped 0.2.8: "Cannot find module 'fs-extra'").
  const closure = checkPackagedDependencies(dist, app);
  if (closure.length) throw new Error('the packaged app lacks runtime dependencies: ' + closure.join('; '));
  if (options.platform === 'win') checkWindowsOutput(dist, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch(error => { console.error('Error: ' + error.message); process.exit(1); });
