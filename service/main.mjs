// Reconcile's local service: the pages, a live state stream (SSE) and the API. Runs inside the Mac app
// (desktop/main.cjs starts it on Electron's own Node) or by itself: `node service/main.mjs`.
//
// Environment: APP_PORT (default 7431), APP_SECRET (the token every API call carries in x-token, or ?token= for the
// stream), APP_HOME (data folder: settings, envelope cache, Pro Tools schema, log).
//
//   GET  /health                      { up, app: 'reconcile', pid }   (no token)
//   GET  /api/events?token=           SSE: "state" events with the whole view
//   POST /api/start { master, backup }   POST /api/confirm   POST /api/cancel
//   POST /api/reconcile { id }        POST /api/repair-backup { id }   POST /api/reconcile-all { includeBackup }
//   POST /api/import/plan             the Match preview: rows, the session's tracks
//   POST /api/import { mode: 'new' | 'match', chosen }
//   POST /api/reveal { what: 'reconciled' | 'backup' | 'session' }
//   POST /api/copy { choice: 'copy' | 'direct' }   the slow-drive question
//   POST /api/protools                { state: 'this' | 'other' | 'none' | 'unknown' }   POST /api/open-session
//
// Save points: after a verification and after each reconcile, the whole scan is saved to savepoint.json in the
// background; it is removed when the app quits normally, so it only brings a scan back after a crash.
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { masterFolders, Scan } from './scan.mjs';
import { markImported, pendingGroups } from './pending.mjs';
import { engineReady, ENGINE, PRO_TOOLS_PROCESS } from './engine.mjs';
import { clearSilent } from './silent.mjs';
import { ImportRefused, importClips, openSession, planMatch, rowsOf, sessionTracks } from './import.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, 'web');
const HOME = process.env.APP_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Reconcile');
const PORT = Number(process.env.APP_PORT) || 7431;
const SECRET = process.env.APP_SECRET || '';
const SETTINGS = path.join(HOME, 'settings.json');
const SAVEPOINT = path.join(HOME, 'savepoint.json');
fs.mkdirSync(HOME, { recursive: true });

const log = (s) => console.log(`${new Date().toISOString()} ${s}`);
const readSettings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { return {}; } };
const writeSettings = (s) => { const tmp = `${SETTINGS}.part`; fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, SETTINGS); };
let settings = readSettings();

let scan = null;
let importState = { state: 'idle' };               // idle | working | done | refused | failed
const clients = new Set();
let pushTimer = null;
let lastPush = '';

// corrected clips not in Pro Tools yet, for the session in hand (read again at most every 2 s, or when asked)
// the chosen session, found in the background: a folder macOS hasn't cleared yet must never stall the service
let knownSession = null;
async function findSession() {
  const m = settings.master;
  if (!m) { knownSession = null; return; }
  const has = async (p) => { try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; } };
  if (!(await has(m))) { knownSession = null; return; }
  knownSession = (await has(path.join(m, 'Audio Files'))) ? m : path.basename(m) === 'Audio Files' ? path.dirname(m) : m;
}
const sessionDir = () => scan?.sessionDir ?? knownSession;
let pending = { session: null, groups: [], clips: 0, at: 0 };
async function refreshPending(force = false) {
  const dir = sessionDir();
  if (!force && pending.session === dir && Date.now() - pending.at < 2000) return pending;
  if (pending.busy) return pending;
  pending.busy = true;
  try { const groups = dir ? await pendingGroups(dir) : []; pending = { session: dir, groups, clips: groups.reduce((n, g) => n + g.files.length, 0), at: Date.now() }; }
  catch (e) { log(`pending check failed: ${e.message}`); pending.busy = false; }
  return pending;
}
function view() {
  if (Date.now() - pending.at > 2000) refreshPending().then(() => push()).catch(() => {});
  return { settings: { master: settings.master ?? '', backup: settings.backup ?? '' }, engine: engineReady(), scan: scan?.view() ?? null, import: importState,
    pending: { session: pending.session, clips: pending.clips, tracks: [...new Set(pending.groups.map((g) => g.track))].length } };
}
function push() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const msg = `event: state\ndata: ${JSON.stringify(view())}\n\n`;
    if (msg === lastPush) return;
    lastPush = msg;
    for (const res of clients) res.write(msg);
  }, 150);
}

// ---- requests
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'" };
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function tokenOk(given) {
  if (!SECRET) return true;
  const a = Buffer.from(String(given ?? '')), b = Buffer.from(SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function body(req) {
  let n = 0; const parts = [];
  for await (const c of req) { n += c.length; if (n > 65536) throw Object.assign(new Error('too large'), { code: 413 }); parts.push(c); }
  if (!n) return {};
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw Object.assign(new Error('not JSON'), { code: 400 }); }
}
function save(why) {
  if (!scan) return;
  const data = JSON.stringify({ why, settings, scan: scan.snapshot() });
  fs.writeFile(`${SAVEPOINT}.part`, data, (e) => { if (e) return log(`save point failed: ${e.message}`); fs.rename(`${SAVEPOINT}.part`, SAVEPOINT, () => log(`save point: ${why}`)); });
  refreshPending(true).then(() => push()).catch(() => {});
}
const newScan = (opts) => new Scan({ cacheDir: path.join(HOME, 'cache', 'envelopes'), copyDirs: settings.copyDirs ?? [], onChange: push, onSave: save, log, ...opts });
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const where = () => ({ sessionDir: sessionDir(), schemaDir: path.join(HOME, 'schema'), address: process.env.PTSL_ADDRESS, proTools: process.env.PRO_TOOLS_APP });

const api = {
  async start(b) {
    const master = String(b.master ?? '').trim(), backup = String(b.backup ?? '').trim();
    if (!isDir(master)) return [400, { error: 'Choose the Pro Tools session folder (or its Audio Files folder).' }];
    if (!isDir(backup)) return [400, { error: 'Choose the backup recording’s folder.' }];
    if (!engineReady()) return [500, { error: `The comparison engine is missing (${ENGINE}).` }];
    if (scan?.working) return [409, { error: 'A repair is still being written. Wait for it to finish.' }];
    scan?.cancel();
    settings = { ...settings, master, backup }; writeSettings(settings); findSession().catch(() => {});
    importState = { state: 'idle' };
    scan = newScan({ master, backup });
    try { fs.rmSync(SAVEPOINT, { force: true }); } catch {}
    log(`start: ${master} against ${backup}`);
    scan.start();
    return [200, { ok: true, id: scan.id }];
  },
  confirm() { scan?.confirm(); return [200, { ok: true }]; },
  cancel() { if (scan?.working) return [409, { error: 'A repair is being written; it finishes first.' }]; scan?.cancel(); scan = null; try { fs.rmSync(SAVEPOINT, { force: true }); } catch {} push(); return [200, { ok: true }]; },
  reconcile(b) { return scan?.reconcile(Number(b.id)) ? [200, { ok: true }] : [409, { error: 'This track can’t be reconciled now.' }]; },
  'repair-backup'(b) { return scan?.repairBackup(Number(b.id)) ? [200, { ok: true }] : [409, { error: 'This backup can’t be repaired now.' }]; },
  'reconcile-all'(b) { if (!scan) return [409, { error: 'Nothing checked yet.' }]; return [200, { ok: true, queued: scan.reconcileAll(!!b.includeBackup) }]; },
  copy(b) {
    if (scan?.stage !== 'askCopy') return [409, { error: 'Nothing is waiting for that answer.' }];
    scan.copyChoice(b.choice);
    if (b.choice === 'copy') {
      // where copies may sit, so the next scan finds (or clears) them
      const dir = scan.copyOffer?.to?.name === 'This Mac' ? null : scan.copyOffer?.to?.dir;
      if (dir && !(settings.copyDirs ?? []).includes(dir)) { settings = { ...settings, copyDirs: [...(settings.copyDirs ?? []), dir] }; writeSettings(settings); }
    }
    return [200, { ok: true }];
  },
  async protools() {
    if (!sessionDir()) return [409, { error: 'Choose the session first.' }];
    return [200, { state: await openSession(where()) }];
  },
  'open-session'() {
    const dir = sessionDir();
    const ptx = dir && fs.readdirSync(dir).filter((f) => /\.ptx$/i.test(f) && !f.startsWith('.')).sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs)[0];
    if (!ptx) return [404, { error: 'No Pro Tools session file (.ptx) in the session folder.' }];
    log(`opening ${ptx} in Pro Tools`);
    // with Pro Tools itself (opening the .ptx alone can do nothing when no app is set for it)
    const app = process.env.PRO_TOOLS_APP || (fs.existsSync('/Applications/Pro Tools.app') ? '/Applications/Pro Tools.app' : null);
    execFile('/usr/bin/open', [...(app ? ['-a', app] : []), path.join(dir, ptx)], (e) => { if (e) log(`open failed: ${e.message}`); });
    return [200, { ok: true, session: ptx }];
  },
  async 'import/plan'() {
    if (!sessionDir()) return [409, { error: 'Choose the session first.' }];
    const groups = (await refreshPending(true)).groups;
    if (!groups.length) return [409, { error: 'There are no corrected sections to import.' }];
    try {
      const tracks = await sessionTracks(where());
      const plan = planMatch(rowsOf(groups), tracks);
      return [200, { rows: plan.rows, tracks: tracks.filter((t) => t.width > 0).map((t) => ({ name: t.name, width: t.width })) }];
    } catch (e) { return [e instanceof ImportRefused ? 409 : 500, { error: e.message }]; }
  },
  async import(b) {
    if (!sessionDir()) return [409, { error: 'Choose the session first.' }];
    if (importState.state === 'working') return [409, { error: 'An import is already running.' }];
    const mode = b.mode === 'match' ? 'match' : 'new';
    const groups = (await refreshPending(true)).groups;
    if (!groups.length) return [409, { error: 'There are no corrected sections to import.' }];
    importState = { state: 'working', mode, text: 'Importing into Pro Tools' }; push();
    try {
      const r = await importClips({ groups, mode, chosen: b.chosen && typeof b.chosen === 'object' ? b.chosen : {}, ...where(), log });
      markImported(sessionDir(), r.placed.map((p) => p.group));
      importState = { state: 'done', mode, placed: r.placed.length, created: r.created,
        unplaced: r.unplaced.map((u) => ({ track: u.group.track, reason: u.reason })),
        tracks: [...new Set(r.placed.map((p) => p.track))] };
      log(`import: ${r.placed.length} placed, ${r.unplaced.length} not`);
    } catch (e) {
      importState = { state: e instanceof ImportRefused ? 'refused' : 'failed', mode, error: e.message };
      log(`import ${importState.state}: ${e.stack || e}`);
    }
    await refreshPending(true);
    push();
    return [200, importState];
  },
  async silent(b) {
    if (!scan || scan.stage !== 'done') return [409, { error: 'Verification hasn’t finished.' }];
    if (b.action !== 'delete') { scan.silentDecision = 'kept'; scan.changed(); return [200, { ok: true }]; }
    const names = Array.isArray(b.names) ? b.names.map(String) : [];
    if (!names.length) return [400, { error: 'No recordings chosen.' }];
    const chosen = scan.silentFiles().filter((f) => names.includes(f.name));
    const open = await openSession(where());
    if (open === 'unknown') return [409, { error: 'Pro Tools is running but didn’t say which session is open. Try again in a moment.' }];
    let kept = [], tracksDeleted = [], trash = chosen;
    if (open === 'this') {
      // Pro Tools stays open: the clips are cleared from its clip list first, then the files go to the Trash
      let pid = 0;
      try { pid = Number(execFileSync('/usr/bin/pgrep', ['-f', PRO_TOOLS_PROCESS]).toString().trim().split('\n')[0]); } catch {}
      try {
        const r = await clearSilent({ files: chosen.map((f) => f.file), pid, log, ...where() });
        const ok = new Set([...r.cleared, ...r.notInSession]);
        trash = chosen.filter((f) => ok.has(f.file));
        kept = r.kept.map((k) => ({ name: chosen.find((f) => f.file === k.file)?.name ?? path.basename(k.file), reason: k.reason }));
        tracksDeleted = r.tracksDeleted;
      } catch (e) {
        log(`silent: ${e.stack || e}`);
        return [409, { error: e.message }];
      }
    }
    const r = scan.trashSilent(trash.map((f) => f.name), process.env.RECONCILE_TRASH || path.join(os.homedir(), '.Trash'));
    r.failed.push(...kept);
    r.tracksDeleted = tracksDeleted;
    r.inProTools = open === 'this';
    log(`silent: ${r.moved.length} moved to the Trash, ${r.failed.length} not; tracks deleted: ${tracksDeleted.join(', ') || 'none'}`);
    return [200, r];
  },
  reveal(b) {
    if (!scan) return [409, { error: 'Nothing checked yet.' }];
    const dir = { reconciled: path.join(scan.sessionDir, 'Reconciled Audio'), backup: path.join(scan.sessionDir, 'Repaired Backup'), session: scan.sessionDir }[b.what];
    if (!dir || !isDir(dir)) return [404, { error: 'That folder doesn’t exist yet.' }];
    execFile('open', [dir], () => {});
    return [200, { ok: true }];
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname === '/health') return send(res, 200, { up: true, app: 'reconcile', pid: process.pid });
    if (url.pathname === '/api/events') {
      if (!tokenOk(url.searchParams.get('token'))) return send(res, 401, { error: 'token' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY });
      res.write(`retry: 1500\nevent: state\ndata: ${JSON.stringify(view())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (!tokenOk(req.headers['x-token'])) return send(res, 401, { error: 'token' });
      const fn = api[url.pathname.slice(5)];
      if (!fn) return send(res, 404, { error: 'no such call' });
      const [code, out] = await fn(await body(req));
      push();
      return send(res, code, out);
    }
    // the pages (no token: they hold none; the page gets it in #token=)
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(WEB, path.normalize(rel));
    if (!file.startsWith(WEB + path.sep) || !TYPES[path.extname(file)] || !fs.existsSync(file)) return send(res, 404, 'Not found', 'text/plain');
    return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)]);
  } catch (e) {
    log(`request failed: ${e.stack || e}`);
    if (!res.headersSent) send(res, e.code >= 400 && e.code < 500 ? e.code : 500, { error: e.message });
  }
});

// a save point left by a crash brings the scan back (a normal quit removes it)
try {
  const sp = JSON.parse(fs.readFileSync(SAVEPOINT, 'utf8'));
  if (sp?.scan?.lines) { scan = Scan.restore(sp.scan, { cacheDir: path.join(HOME, 'cache', 'envelopes'), copyDirs: settings.copyDirs ?? [], onChange: push, onSave: save, log }); log(`restored the save point (${sp.why})`); }
} catch {}
server.listen(PORT, '127.0.0.1', () => {
  log(`Reconciler on http://127.0.0.1:${PORT}`);
  findSession().then(() => refreshPending(true)).then(() => push()).catch(() => {});
});

function stop() {
  log('stopping');
  try { fs.rmSync(SAVEPOINT, { force: true }); fs.rmSync(`${SAVEPOINT}.part`, { force: true }); } catch {}   // save points last until the app quits
  scan?.cancel();
  for (const res of clients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
if (process.env.APP_PARENT_PIPE) process.stdin.on('end', stop).resume();
