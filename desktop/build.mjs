#!/usr/bin/env node
// Build "<Name>.app" and an installer disk image (.dmg) from main.cjs plus your service's files.
// Put this folder at <project>/desktop/, set BUILD below, then:  cd desktop && npm i -D electron @electron/packager && node build.mjs
//
// Steps: shell (main.cjs + minimal package.json) → service files copied into Resources/engine (no .env, data or
// logs) → icon (macos/app-icon) → @electron/packager → ad-hoc signature → DMG with an Applications shortcut.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

// ---- BUILD ----------------------------------------------------------------------
const BUILD_CONFIG = {
  name: 'Reconciler',
  bundleId: 'ca.arraymusic.reconcile',
  category: 'public.app-category.productivity',
  copyright: 'Arraymusic',
  // Paths relative to the project root that make up the service. Never .env, data/ or logs/.
  include: ['package.json', '.env.example', 'service', 'engine/reconcile-engine', 'lib/blocks/ptsl-client', 'node_modules'],
  optional: [],                       // copied when present (e.g. a downloaded library)
  // macos/app-icon: SF Symbol + two colours → .icns. Or set icns to a ready-made file.
  icon: { script: '../lib/blocks/app-icon/make-icon.sh', symbol: 'waveform', top: '22C55E', bottom: '15803D' },
  icns: null,
  // A stable identity keeps macOS permissions (Local Network, microphone...) across updates; ad hoc when not found.
  sign: process.env.SIGN_IDENTITY || 'Big Dumb Robot Code Signing',   // stable: macOS keeps its folder permission across updates        // e.g. 'My Company Code Signing' (macos/signing-identity)
  // Info.plist additions, e.g. { NSLocalNetworkUsageDescription: 'Talks to your console on the network.' }
  extendInfo: {},
};
// ---------------------------------------------------------------------------------

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DESKTOP, '..');
const BUILD = path.join(DESKTOP, 'build');
const DIST = path.join(DESKTOP, 'dist');
const { name: NAME } = BUILD_CONFIG;
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const arch = process.arch === 'x64' ? 'x64' : 'arm64';
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const step = (text) => console.log(`\n> ${text}`);

fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });

step('Preparing the app shell');
const shellDir = path.join(BUILD, 'shell');
fs.mkdirSync(shellDir);
fs.copyFileSync(path.join(DESKTOP, 'main.cjs'), path.join(shellDir, 'main.cjs'));
fs.copyFileSync(path.join(DESKTOP, 'lifecycle.cjs'), path.join(shellDir, 'lifecycle.cjs'));
fs.copyFileSync(path.join(DESKTOP, 'preload.cjs'), path.join(shellDir, 'preload.cjs'));
fs.writeFileSync(path.join(shellDir, 'package.json'), JSON.stringify({ name: BUILD_CONFIG.bundleId.split('.').pop(), productName: NAME, version, main: 'main.cjs' }, null, 2));

step('Building the comparison engine');
run('cc', ['-O2', '-Wall', '-o', path.join(ROOT, 'engine', 'reconcile-engine'), path.join(ROOT, 'engine', 'engine.c'), path.join(ROOT, 'engine', 'wav.c'), '-lm']);

step('Copying the service');
const engineDir = path.join(BUILD, 'engine');
const copy = (rel, optional = false) => {
  const from = path.join(ROOT, rel);
  if (!fs.existsSync(from)) {
    if (optional) return console.warn(`  (skipped ${rel}: not found)`);
    throw new Error(`Missing ${rel}`);
  }
  fs.cpSync(from, path.join(engineDir, rel), { recursive: true, filter: (src) => !/\.DS_Store$|\/\.env$/.test(src) });
};
for (const rel of BUILD_CONFIG.include) copy(rel);
for (const rel of BUILD_CONFIG.optional) copy(rel, true);

step('Icon');
let icns = BUILD_CONFIG.icns ? path.resolve(DESKTOP, BUILD_CONFIG.icns) : path.join(BUILD, 'icon.icns');
if (!BUILD_CONFIG.icns) {
  const { script, symbol, top, bottom } = BUILD_CONFIG.icon;
  run('bash', [path.resolve(DESKTOP, script), symbol, icns, top, bottom]);
}

step(`Packaging (${arch})`);
const [appDir] = await packager({
  dir: shellDir, out: path.join(BUILD, 'out'), name: NAME, executableName: NAME, platform: 'darwin', arch, icon: icns,
  appBundleId: BUILD_CONFIG.bundleId, appCategoryType: BUILD_CONFIG.category, appVersion: version, appCopyright: BUILD_CONFIG.copyright,
  asar: true, extraResource: [engineDir], overwrite: true, quiet: true, extendInfo: BUILD_CONFIG.extendInfo,
});
const appPath = path.join(appDir, `${NAME}.app`);

// Ad-hoc signature so macOS runs it here. For other people's Macs, sign and notarize: macos/release.
const identities = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning']).toString();
const signAs = BUILD_CONFIG.sign && identities.includes(BUILD_CONFIG.sign) ? BUILD_CONFIG.sign : '-';
step(`Signing (${signAs === '-' ? 'ad hoc' : signAs})`);
if (BUILD_CONFIG.sign && signAs === '-') console.warn(`  (${BUILD_CONFIG.sign} not found: ad hoc, so macOS asks for permissions again after each update)`);
run('codesign', ['--force', '--deep', '--sign', signAs, appPath]);

step('Disk image');
const dmgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-dmg-'));
run('ditto', [appPath, path.join(dmgDir, `${NAME}.app`)]);
fs.symlinkSync('/Applications', path.join(dmgDir, 'Applications'));
const dmg = path.join(DIST, `${NAME} ${version}.dmg`);
fs.rmSync(dmg, { force: true });
run('hdiutil', ['create', '-volname', NAME, '-srcfolder', dmgDir, '-ov', '-format', 'UDZO', '-quiet', dmg]);
fs.rmSync(dmgDir, { recursive: true, force: true });

const finalApp = path.join(DIST, `${NAME}.app`);
fs.rmSync(finalApp, { recursive: true, force: true });
run('ditto', [appPath, finalApp]);
fs.rmSync(path.join(BUILD, 'out'), { recursive: true, force: true });
console.log(`\nDone.\n  Installer: ${dmg}\n  App:       ${finalApp}`);
