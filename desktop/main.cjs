// electron-shell: turn a local Node web service into a real Mac app. The app starts the service as a child
// process on Electron's own Node, waits until it answers, and shows its pages in a window. Quitting the app stops
// the service gracefully (it saves on SIGTERM). The service's code ships inside the app (Resources/engine); the
// person's files (.env with the token, data, logs) live in ~/Library/Application Support/<App>, so updating the
// app never touches them.
//
// Change the CONFIG block, keep the rest. Run in development with `electron main.cjs` from the shell folder.

'use strict';

const { app, BrowserWindow, Menu, shell, clipboard, dialog, nativeTheme, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const dgram = require('node:dgram');
const { createEngineLifecycle, portAvailable, availablePort } = require('./lifecycle.cjs');

// ---- CONFIG ---------------------------------------------------------------------
const CONFIG = {
  name: 'Reconciler',
  dataFolder: null,
  entry: ['service', 'main.mjs'],               // the service's start file, inside the engine folder
  devEngineDir: path.resolve(__dirname, '..'),  // where the service is when not packaged
  portVar: 'APP_PORT', defaultPort: 7431,
  secretVar: 'APP_SECRET',                       // filled with a random token on first run
  homeVar: 'APP_HOME',                           // tells the service where its data folder is
  extraEnv: {},
  healthPath: '/health',
  background: '#0f1115',
  pages: [
    { label: 'Reconciler', path: '/', accelerator: 'CmdOrCtrl+1', home: true },
  ],
  copyLink: null,
  keepRunningWhenWindowCloses: false,            // nothing else uses the service: quitting the window quits the app
  appId: 'reconcile',
  askLocalNetwork: null,
};
// ---------------------------------------------------------------------------------

app.setName(CONFIG.name);
if (CONFIG.dataFolder) app.setPath('userData', path.join(app.getPath('appData'), CONFIG.dataFolder));   // keeps settings, token and data across a rename
const ENGINE_DIR = app.isPackaged ? path.join(process.resourcesPath, 'engine') : CONFIG.devEngineDir;
const HOME = app.getPath('userData');
const ENV_FILE = path.join(HOME, '.env');
const LOG_FILE = path.join(HOME, 'logs', 'engine.log');

const engine = createEngineLifecycle();
let window = null;
let settings = null; // { port, secret }
let quitting = false;
let restarts = [];

/** First run: .env from the bundled .env.example with a random token (mode 600). Then read port and token. */
function loadSettings() {
  fs.mkdirSync(HOME, { recursive: true });
  if (!fs.existsSync(ENV_FILE)) {
    const template = fs.readFileSync(path.join(ENGINE_DIR, '.env.example'), 'utf8');
    const secret = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(ENV_FILE, template.replace(new RegExp(`^${CONFIG.secretVar}=.*$`, 'm'), `${CONFIG.secretVar}=${secret}`), { mode: 0o600, flag: 'wx' });
  }
  const env = util.parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
  return { port: Number(env[CONFIG.portVar]) || CONFIG.defaultPort, secret: env[CONFIG.secretVar] ?? '' };
}

const base = () => `http://127.0.0.1:${settings.port}`;
const pageUrl = (p) => `${base()}${p}#token=${encodeURIComponent(settings.secret)}`;
const linkUrl = (p) => `${base()}${p}?token=${encodeURIComponent(settings.secret)}`;
const homeUrl = () => pageUrl((CONFIG.pages.find((p) => p.home) ?? CONFIG.pages[0]).path);

async function healthy() {
  try {
    return (await fetch(`${base()}${CONFIG.healthPath}`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

function startEngine() {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  const out = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(out, `\n===== ${new Date().toISOString()} starting (app ${app.getVersion()}) =====\n`);
  const child = spawn(process.execPath, [path.join(ENGINE_DIR, ...CONFIG.entry)], {
    cwd: HOME,
    stdio: ['pipe', out, out],                       // the service leaves when this pipe closes (APP_PARENT_PIPE)
    // ELECTRON_RUN_AS_NODE makes Electron's binary behave as plain Node for the child.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [CONFIG.homeVar]: HOME, [CONFIG.portVar]: String(settings.port), [CONFIG.secretVar]: settings.secret, APP_PARENT_PIPE: '1', ...CONFIG.extraEnv },
  });
  fs.closeSync(out);
  engine.attach(child, (code, signal) => {
    if (quitting) return;
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < 60000);
    if (restarts.length < 3) {
      restarts.push(now); // restart after a crash, at most 3 times a minute
      startEngine();
      return;
    }
    dialog.showErrorBox(`${CONFIG.name} stopped`, `The service stopped (${signal ?? `exit code ${code}`}) and could not be restarted.\n\nDetails are in the log:\n${LOG_FILE}`);
  });
  return child;
}

// The port answers: if it is one of our own services left from before (a crashed or replaced app), stop it.
async function stopLeftoverEngine() {
  let info = null;
  try { info = await (await fetch(`${base()}${CONFIG.healthPath}`, { signal: AbortSignal.timeout(1000) })).json(); } catch { return; }
  if (info?.app !== CONFIG.appId || !Number.isInteger(info.pid) || info.pid === process.pid) return;
  try { process.kill(info.pid, 'SIGTERM'); } catch { return; }
  for (let i = 0; i < 20 && (await healthy()); i++) await new Promise((r) => setTimeout(r, 200));
  if (await healthy()) { try { process.kill(info.pid, 'SIGKILL'); } catch {} await new Promise((r) => setTimeout(r, 500)); }
}
// macOS asks "Allow <App> to find devices on local networks?" only for the app's own traffic, not its service's.
function askLocalNetwork() {
  if (!CONFIG.askLocalNetwork) return;
  try { const s = dgram.createSocket('udp4'); s.on('error', () => { try { s.close(); } catch {} });
    s.bind(0, () => { s.setBroadcast(true); s.send(Buffer.from('hello'), CONFIG.askLocalNetwork.port, '255.255.255.255', () => setTimeout(() => { try { s.close(); } catch {} }, 500)); }); } catch {}
}

async function waitForEngine(child, timeoutMs = 20000) {
  for (const until = Date.now() + timeoutMs; Date.now() < until; ) {
    if (await healthy()) return true;
    if (child && child.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function stopEngine(graceMs = 3000) {
  return engine.stop(graceMs); // expected shutdown does not trigger crash recovery
}

async function savePort(port) {
  settings.port = port;
  const contents = fs.readFileSync(ENV_FILE, 'utf8');
  const line = new RegExp(`^${CONFIG.portVar}=.*$`, 'm');
  fs.writeFileSync(ENV_FILE, line.test(contents) ? contents.replace(line, `${CONFIG.portVar}=${port}`) : `${contents.trimEnd()}\n${CONFIG.portVar}=${port}\n`, { mode: 0o600 });
}

function lastLogLines(n = 12) {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-n).join('\n');
  } catch {
    return '(no log)';
  }
}

function showWindow(url = homeUrl()) {
  if (window && !window.isDestroyed()) {
    if (url) window.loadURL(url);
    window.show();
    window.focus();
    return;
  }
  const webPreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') };
  window = new BrowserWindow({ width: 1280, height: 860, minWidth: 720, minHeight: 520, title: CONFIG.name, backgroundColor: CONFIG.background, show: false, webPreferences });
  window.once('ready-to-show', () => window.show());
  // The service's own pages open in the app; anything else in the default browser.
  const own = (target) => target.startsWith(`${base()}/`);
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (own(target)) new BrowserWindow({ width: 1280, height: 800, backgroundColor: CONFIG.background, title: CONFIG.name, webPreferences }).loadURL(target);
    else if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (own(target)) return;
    event.preventDefault();
    if (/^https?:/.test(target)) shell.openExternal(target);
  });
  window.on('closed', () => {
    window = null;
  });
  window.loadURL(url);
}

// The page's native folder dialogs. Only the main window's own page may ask (not a stray frame or another site).
function fromOwnPage(event) {
  try {
    return window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
      && new URL(event.senderFrame.url).origin === new URL(base()).origin;
  } catch { return false; }
}
const DEFAULTS = { master: path.join(app.getPath('documents'), 'Pro Tools'), backup: '/Volumes' };
ipcMain.handle('reconcile:pick-folder', async (event, kind, current) => {
  if (!fromOwnPage(event)) return null;
  const k = kind === 'backup' ? 'backup' : 'master';
  const start = typeof current === 'string' && current && fs.existsSync(current) ? current : DEFAULTS[k];
  const r = await dialog.showOpenDialog(window, {
    title: k === 'master' ? 'Choose the Pro Tools session folder' : 'Choose the backup recording’s folder',
    buttonLabel: 'Choose', defaultPath: fs.existsSync(start) ? start : app.getPath('home'), properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

function buildMenu() {
  const file = [
    ...CONFIG.pages.map((p) => ({ label: p.label, accelerator: p.accelerator, click: () => showWindow(pageUrl(p.path)) })),
    { type: 'separator' },
    ...(CONFIG.copyLink ? [{ label: CONFIG.copyLink.label, accelerator: CONFIG.copyLink.accelerator, click: () => clipboard.writeText(linkUrl(CONFIG.copyLink.path)) }] : []),
    { label: 'Open in Browser', click: () => shell.openExternal(homeUrl()) },
    { type: 'separator' },
    { label: 'Show Saved Files in Finder', click: () => shell.openPath(HOME) },
    { label: 'Show Log', click: () => shell.openPath(LOG_FILE) },
    { type: 'separator' },
    {
      label: 'Restart Service',
      click: async () => {
        await stopEngine();
        restarts = [];
        if (await waitForEngine(startEngine())) window?.webContents.reload();
      },
    },
    { type: 'separator' },
    { role: 'close' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: CONFIG.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit', label: `Quit ${CONFIG.name}` }] },
    { label: 'File', submenu: file },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ]));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow(null));

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    app.setAboutPanelOptions({ applicationName: CONFIG.name, applicationVersion: app.getVersion(), credits: `Saved files: ${HOME}` });
    try {
      settings = loadSettings();
    } catch (err) {
      dialog.showErrorBox(`${CONFIG.name} could not start`, `Could not read the settings in ${HOME}.\n\n${err.message}`);
      app.exit(1);
      return;
    }
    buildMenu();

    if (await healthy()) await stopLeftoverEngine();
    if (!(await portAvailable(settings.port))) await savePort(await availablePort());

    // Ask macOS for the session folder here, in the app itself, so its permission prompt shows (a background service
    // asking can wait on it unseen). Never waits for the answer.
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'settings.json'), 'utf8'));
      for (const dir of [saved.master, saved.backup].filter(Boolean)) fs.promises.readdir(dir).catch(() => {});
    } catch {}
    const child = startEngine();
    if (!(await waitForEngine(child))) {
      quitting = true;
      dialog.showErrorBox(`${CONFIG.name} could not start`, `The service did not start. Last lines of the log:\n\n${lastLogLines()}`);
      await stopEngine();
      app.exit(1);
      return;
    }
    showWindow(homeUrl());
    askLocalNetwork();
  });

  app.on('window-all-closed', () => {
    if (!CONFIG.keepRunningWhenWindowCloses) app.quit();
  });
  app.on('activate', () => {
    if (settings && (!window || window.isDestroyed())) showWindow(homeUrl());
  });
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    stopEngine().then(() => app.exit(0));
  });
}
