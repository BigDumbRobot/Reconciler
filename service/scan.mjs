// One Reconcile run: index the master and backup folders, read the backup's envelopes, pair and verify every master
// take inside the backup, then repair what the user asks for. The page watches `scan.view()` (sent over SSE).
//
//   const scan = new Scan({ master, backup, cacheDir, onChange });
//   scan.start();                 // runs to the end by itself; scan.confirm() answers the wrong-folder question
//   scan.reconcile(lineId);       // a red line: new clip files from the backup, verified on disk
//   scan.repairBackup(lineId);    // an orange line: the backup's bad stretch rebuilt from the master
//
// Masters are never written. Repairs are new files in <session>/Reconciled Audio and <session>/Repaired Backup.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { runEngine } from './engine.mjs';
import { copyFile, copyTargets, readSpeed, SLOW_MBPS } from './drives.mjs';
import { record, written } from './pending.mjs';

/** The drive a path is on, by name ("SD CARD"; "This Mac" for the startup disk). */
function volumeName(p) { const m = /^\/Volumes\/([^/]+)/.exec(p); return m ? m[1] : 'This Mac'; }

export const HANDLE_S = 15;                        // seconds of untouched master audio either side of a repair
export const PAIR_THRESHOLD = 0.3;                 // below this share of tracks found: "is this the right backup?"
const MASTER_KINDS = new Set(['master_silence', 'master_held', 'master_differs', 'master_skip', 'master_concealed']);
// Repaired from the backup only where the master is plainly wrong: digital silence or a stuck value (8 samples or
// more), or a concealment: a few samples the master's recorder (or the network before it) lost and drew a straight
// line across, while the backup has the real waveform (the engine's four tests, engine.c "concealment"). Where the
// two simply differ otherwise, either side could be the wrong one (a card glitch looks the same), so that is
// reported and never written over the master.
const FIXABLE = new Set(['master_silence', 'master_held', 'master_concealed']);
const MIN_FIX = 8;
// silence or a stuck value shorter than MIN_FIX is too short to prove anything; a concealment is proven by its shape
const tooShort = (e) => e.kind !== 'master_concealed' && e.len < MIN_FIX;
/** The walk reports a concealment twice: as the concealment and as the plain difference over the same samples. */
function dropShadowed(events) {
  const c = events.filter((e) => e.kind === 'master_concealed');
  return c.length ? events.filter((e) => e.kind !== 'master_differs' || !c.some((x) => x.start <= e.start && e.start + e.len <= x.start + x.len)) : events;
}
/** A checked line's verdict from its events: red only for what Reconcile can repair. A master "skip" (audio the backup
 *  has and the master lacks) is grey too: on a card that lags one channel for a while it is the card's fault. */
function classify(l) {
  const holes = l.holes ?? [];
  // the walk's events inside a dropout are the dropout itself
  const evs = l.events.filter((e) => !holes.some((h) => overlaps([h.start, h.start + h.len], [e.start, e.start + Math.max(1, e.len)])));
  // a dropout in the master is an error on its own: no backup needed to see it, none needed to fill it
  if (holes.some((h) => !h.covered)) return 'errors';
  // other repairs only on a sample-exact lock: a near-silent track placed by another take's position proves nothing
  if (l.pair?.state === 'exact' && evs.some((e) => FIXABLE.has(e.kind) && !tooShort(e) && !e.covered)) return 'errors';
  if (evs.some((e) => !e.covered && (e.kind === 'master_differs' || e.kind === 'master_skip' || FIXABLE.has(e.kind)))) return 'differs';
  if (holes.length || evs.some((e) => e.covered)) return 'repaired';
  if (evs.some((e) => BACKUP_KINDS.has(e.kind))) return 'backupErrors';
  return 'clean';
}
const BACKUP_KINDS = new Set(['backup_silence', 'backup_held', 'backup_missing', 'backup_skip']);
const MAX_ATTEMPTS = 3;
const FILL_RADIUS = 4096;                          // samples either side of the expected place a hole's audio is looked for
const AUDIO = /\.(wav|bwf)$/i;

// ------------------------------------------------------------------------------------------------ helpers
export function fmtTime(samples, rate = 48000) {
  const s = Math.max(0, samples) / rate, m = Math.floor(s / 60), r = s - m * 60;
  const h = Math.floor(m / 60);
  const mm = h ? String(m % 60).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${r.toFixed(3).padStart(6, '0')}`;
}
export function fmtLen(samples, rate = 48000) {
  if (samples < rate / 100) return `${samples} sample${samples === 1 ? '' : 's'}`;
  const ms = (samples / rate) * 1000;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}
/** "AMBI_01 L" → { track: 'AMBI', side: 'L', stem: 'AMBI L' }; Pro Tools names recordings <track>_<NN>. */
export function parseName(base) {
  const m = /^(.*?)_(\d+)(?:-\d+)*(?:([ .])([LR]|\d+))?$/.exec(base);
  if (!m) return { track: base, side: '', stem: base };
  return { track: m[1], side: m[4] ?? '', stem: m[4] ? `${m[1]} ${m[4]}` : m[1] };
}
export function describeHole(h, rate, others = 0) {
  const at = fmtTime(h.start, rate), len = fmtLen(h.len, rate);
  const also = others ? `; at the same moment on ${others} other track${others === 1 ? '' : 's'} of this take` : '';
  const done = h.covered ? ` (repaired: ${h.covered})` : '';
  return `Dropout: ${len} of digital silence inside the audio at ${at}${also}${done}`;
}
export function describe(ev, rate) {
  const at = fmtTime(ev.start, rate), len = fmtLen(ev.len || ev.amount || 0, rate);
  switch (ev.kind) {
    case 'master_silence': return `Silent for ${len} at ${at}`;
    case 'master_held': return `Stuck on one value for ${len} at ${at}`;
    case 'master_concealed': return `Patched over for ${len} at ${at}: the recording drew a straight line where samples were lost; the backup has the real audio`;
    case 'master_differs': return `Differs from the backup for ${len} at ${at} (can’t tell which is right: not repaired)`;
    case 'master_skip': return `Missing ${fmtLen(ev.amount, rate)} at ${at} that the backup has (often the backup lagging; not repaired)`;
    case 'backup_silence': return `Backup silent for ${len} at ${at}`;
    case 'backup_held': return `Backup stuck on one value for ${len} at ${at}`;
    case 'backup_missing': return `Backup has no audio for ${len} at ${at}`;
    case 'backup_skip': return `Backup dropped ${fmtLen(ev.amount, rate)} at ${at}`;
    default: return `${ev.kind} at ${at}`;
  }
}
/** [start, end) ranges widened by `pad` and clipped to [0, max), overlaps merged. */
export function regions(ranges, pad, max) {
  const r = ranges.map(([a, b]) => [Math.max(0, a - pad), Math.min(max, b + pad)]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const x of r) { const last = out[out.length - 1]; if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]); else out.push([...x]); }
  return out;
}
const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];
const openHoles = (l) => (l.holes ?? []).filter((h) => !h.covered).map((h) => [h.start, h.start + h.len]);

function listAudio(dir, recursive, depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;                                   // hidden files and macOS "._" shadows
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (recursive && depth < 6) listAudio(p, true, depth + 1, out); continue; }
    if (!e.isFile() || !AUDIO.test(e.name)) continue;
    try { const st = fs.statSync(p); if (st.size > 1024) out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs }); } catch {}
  }
  return out;
}

/** The session folder and its Audio Files folder, from either one (or a plain folder of recordings). */
export function masterFolders(chosen) {
  const af = path.join(chosen, 'Audio Files');
  if (fs.existsSync(af) && fs.statSync(af).isDirectory()) return { audio: af, session: chosen };
  if (path.basename(chosen) === 'Audio Files') return { audio: chosen, session: path.dirname(chosen) };
  return { audio: chosen, session: chosen };
}

function freeName(dir, base, suffix, taken) {
  for (let k = 1; ; k++) {
    const p = path.join(dir, `${base}_${suffix}${k}.wav`);
    if (!taken.has(p) && !fs.existsSync(p)) { taken.add(p); return p; }
  }
}

// ------------------------------------------------------------------------------------------------- the scan
export class Scan {
  constructor({ master, backup, cacheDir, copyDirs = [], onChange = () => {}, onSave = () => {}, log = () => {} }) {
    this.copyDirs = copyDirs; this.onSave = onSave;
    this.id = crypto.randomUUID();
    this.masterChosen = master; this.backupDir = backup;
    const f = masterFolders(master); this.audioDir = f.audio; this.sessionDir = f.session;
    this.cacheDir = cacheDir;
    this.onChange = onChange; this.log = log;
    this.stage = 'starting'; this.stageText = 'Starting'; this.progress = 0; this.error = null;
    this.lines = []; this.takes = []; this.backups = [];
    this.preflight = null; this.summary = null;
    this.abort = new AbortController();
    this.queue = []; this.working = false; this.outputs = new Set();
    this.confirmWait = null;
    this.reconcilePass = { written: 0, active: false };
  }

  changed() { this.onChange(this); }
  cancel() { this.abort.abort(); if (this.confirmWait) this.confirmWait.resolve(false); if (this.copyWait) this.copyWait.resolve('direct'); }

  /** Answer to the wrong-folder question: continue with this backup. */
  /** Answer to the slow-drive question: 'copy' (to the fastest drive first) or 'direct' (read the backup where it is). */
  copyChoice(c) { if (this.copyWait) this.copyWait.resolve(c === 'copy' ? 'copy' : 'direct'); }

  confirm() { if (this.confirmWait) { this.confirmWait.resolve(true); this.confirmWait = null; } }

  async start() {
    try { await this.#run(); }
    catch (e) {
      if (this.abort.signal.aborted) return;
      this.stage = 'error'; this.error = e.message || String(e); this.log(`scan failed: ${e.stack || e}`);
      this.changed();
    }
  }

  #setStage(stage, text, progress = this.progress) { this.stage = stage; this.stageText = text; this.progress = progress; this.changed(); }

  async #probe(files, onEach) {
    const out = [];
    for (let i = 0; i < files.length; i += 64) {
      if (this.abort.signal.aborted) return out;
      const r = await runEngine(['probe', ...files.slice(i, i + 64).map((f) => f.path)], { signal: this.abort.signal });
      out.push(...r.lines); onEach?.(out.length);
    }
    return out;
  }

  async #run() {
    const sig = this.abort.signal;
    if (path.resolve(this.audioDir) === path.resolve(this.backupDir) || path.resolve(this.sessionDir) === path.resolve(this.backupDir))
      throw new Error('The backup is the same folder as the master. Choose the backup recording’s own folder.');
    // 1. index
    this.#setStage('indexing', 'Finding the recordings', 0);
    const mFiles = listAudio(this.audioDir, false).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    if (!mFiles.length) throw new Error(`No WAV recordings in ${this.audioDir}.`);
    const bFiles = listAudio(this.backupDir, true).filter((f) => !f.path.startsWith(this.audioDir + path.sep));
    if (!bFiles.length) throw new Error(`No WAV recordings in the backup folder ${this.backupDir}.`);
    if (bFiles.length > 512) throw new Error(`The backup folder holds ${bFiles.length} recordings; Reconciler reads up to 512. Choose the folder of one session.`);
    const mProbe = await this.#probe(mFiles);
    const bProbe = await this.#probe(bFiles);
    if (sig.aborted) return;
    this.backups = bFiles.map((f, i) => ({ ...f, idx: i, info: bProbe[i] ?? { ok: false, error: 'not read' } })).filter((b) => b.info.ok);
    if (!this.backups.length) throw new Error('None of the backup recordings could be read.');
    // lines: one per master file (one per channel for multichannel files)
    for (let i = 0; i < mFiles.length; i++) {
      const f = mFiles[i], p = mProbe[i] ?? { ok: false, error: 'not read' };
      const base = path.basename(f.path).replace(AUDIO, '');
      const chans = p.ok ? p.channels : 1;
      for (let c = 0; c < chans; c++) {
        const id = this.lines.length;
        this.lines.push({
          id, file: f.path, base: chans > 1 ? `${base}_ch${c + 1}` : base, name: chans > 1 ? `${base} (channel ${c + 1})` : base, ch: c,
          ...parseName(base), rate: p.rate ?? 48000, frames: p.frames ?? 0, tref: p.tref ?? 0, hasBext: !!p.bext,
          verify: p.ok ? { state: 'waiting', p: 0 } : { state: 'failed', p: 1, reason: `Can’t read this file: ${p.error}` },
          pair: null, segs: [], events: [],
          repair: { state: 'none', p: 0, files: [], reason: '' },
          backupRepair: { state: 'none', p: 0, files: [], reason: '' },
        });
      }
    }
    // takes: the tracks of one record pass share their start position
    const groups = new Map();
    for (const l of this.lines) {
      if (l.verify.state === 'failed') continue;
      const key = l.hasBext ? `${l.tref}|${l.rate}` : `file|${l.id}`;
      if (!groups.has(key)) groups.set(key, { tref: l.tref, lines: [] });
      groups.get(key).lines.push(l.id);
    }
    this.takes = [...groups.values()].sort((a, b) => a.tref - b.tref).map((t, i) => ({ ...t, n: i + 1 }));
    for (const t of this.takes) for (const id of t.lines) this.lines[id].take = t.n;
    this.changed();

    // 2. the backup's drive: if it's slow, offer a plain full-speed copy to the fastest drive first; then the backup's
    // envelopes (the index), read from the copy when there is one
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const keyOf = (f) => crypto.createHash('sha1').update(`${f.path}|${f.size}|${f.mtimeMs}`).digest('hex');
    for (const b of this.backups) { b.key = keyOf(b); b.env = path.join(this.cacheDir, `${b.key}.env`); }
    const total = this.backups.reduce((s, b) => s + b.size, 0) || 1;
    const homeCopies = path.join(path.dirname(this.cacheDir), 'copies');
    // a copy already made (this Mac's or another drive's) is used as it is
    const known = [homeCopies, ...(this.copyDirs ?? [])];
    for (const b of this.backups) for (const d of known) { const c = path.join(d, `${b.key}.wav`); if (!b.read && fs.existsSync(c) && fs.statSync(c).size === b.size) b.read = c; }
    const uncopied = this.backups.filter((b) => !b.read);
    if (uncopied.length) {
      this.#setStage('speed', 'Checking how fast the backup’s drive reads', 0.01);
      const big = [...uncopied].sort((x, y) => y.size - x.size)[0];
      const mbps = await readSpeed(big.path);
      if (sig.aborted) return;
      this.driveSpeed = Math.round(mbps);
      if (mbps < SLOW_MBPS) {
        this.#setStage('speed', 'The backup’s drive is slow: finding the fastest drive for a copy', 0.02);
        const need = uncopied.reduce((s, b) => s + b.size, 0);
        const targets = await copyTargets({ exclude: big.path, need, home: path.dirname(path.dirname(this.cacheDir)) });
        if (sig.aborted) return;
        const best = targets[0];
        if (best && best.mbps > mbps * 1.5) {
          this.copyOffer = { from: volumeName(big.path), mbps: Math.round(mbps), bytes: need, files: uncopied.length,
            to: { name: best.name, dir: best.dir, mbps: Math.round(best.mbps), measured: best.measured, free: best.free },
            minutesCard: Math.ceil(need / 1e6 / mbps / 60), minutesCopy: Math.ceil(need / 1e6 / Math.min(mbps, best.mbps) / 60) };
          this.#setStage('askCopy', `The backup is on a slow drive (${Math.round(mbps)} MB/s)`, 0.02);
          const choice = await new Promise((resolve) => { this.copyWait = { resolve }; });
          this.copyWait = null;
          if (sig.aborted) return;
          this.copyOffer.choice = choice;
          if (choice === 'copy') {
            // 2a. the copy: one file after another, at full speed, nothing else reading the drive meanwhile
            let done = 0, part = 0; const t0 = Date.now();
            const report = () => {
              const got = done + part, rate = got / Math.max(1, (Date.now() - t0) / 1000) / 1e6;
              const left = rate > 1 ? Math.ceil((need - got) / 1e6 / rate / 60) : null;
              this.#setStage('copying', `Copying the backup to ${best.name}: ${Math.round(got / 1e9)} of ${Math.round(need / 1e9)} GB${rate > 1 ? ` · ${Math.round(rate)} MB/s` : ''}${left ? ` · about ${left} min left` : ''}`, 0.6 * got / need);
            };
            const keep = new Set(this.backups.map((b) => `${b.key}.wav`));
            try { for (const f of fs.readdirSync(best.dir)) if (/^[0-9a-f]{40}\.wav(\.part)?$/.test(f) && !keep.has(f.replace(/\.part$/, ''))) fs.rmSync(path.join(best.dir, f)); } catch {}
            for (const b of uncopied) {
              if (sig.aborted) return;
              const dst = path.join(best.dir, `${b.key}.wav`);
              await copyFile(b.path, dst, { signal: sig, onBytes: (n) => { part = n; report(); } });
              if (sig.aborted) return;
              b.read = dst; done += b.size; part = 0; report();
            }
            this.copiedTo = best.dir;
          }
        }
      }
    }
    // copies of other backups are removed from this Mac: only the one being checked is kept
    try {
      const keep = new Set(this.backups.map((b) => `${b.key}.wav`));
      for (const f of fs.readdirSync(homeCopies)) if (!keep.has(f.replace(/\.part$/, ''))) fs.rmSync(path.join(homeCopies, f));
    } catch {}

    // 2b. the index: every backup file's envelope (cached)
    const fromCopy = this.backups.every((b) => b.read);
    const slow = !fromCopy && this.driveSpeed !== undefined && this.driveSpeed < SLOW_MBPS;
    let doneBytes = 0; const partial = new Map(); const t1 = Date.now();
    const report = () => {
      const done = doneBytes + [...partial.values()].reduce((s, x) => s + x, 0), p = done / total;
      const n = this.backups.filter((b) => b.ready).length;
      const base = this.copiedTo ? 0.6 : 0.02, span = (this.copiedTo ? 0.65 : 0.7) - base;
      this.#setStage('envelopes', `Indexing the backup: ${n} of ${this.backups.length} file${this.backups.length === 1 ? '' : 's'}`, base + span * p);
    };
    report();
    const todo = this.backups.filter((b) => { if (fs.existsSync(b.env)) { b.ready = true; doneBytes += b.size; return false; } return true; });
    const worker = async () => {
      for (let b; (b = todo.shift()) && !sig.aborted; ) {
        const r = await runEngine(['envelope', b.read ?? b.path, b.env], { signal: sig, onLine: (o) => { if (o.p !== undefined) { partial.set(b.idx, o.p * b.size); report(); } } });
        if (r.lines.at(-1)?.ok) b.ready = true;
        else if (!sig.aborted) { b.envFailed = true; this.log(`backup read failed: ${b.path}: ${r.lines.at(-1)?.error ?? r.stderr}`); }
        partial.delete(b.idx); doneBytes += b.size; report();
      }
    };
    void t1;
    await Promise.all(Array.from({ length: slow ? 1 : 3 }, worker));   // one at a time from a slow drive
    if (sig.aborted) return;
    this.backups = this.backups.filter((b) => !b.envFailed);

    // 3. the wrong-folder guard: pair a few takes first
    this.hints = new Map();                          // stem → { b, ch, K }: backup position = K + session position
    const sample = this.takes.length <= 3 ? this.takes : [this.takes[0], this.takes[Math.floor(this.takes.length / 2)], this.takes.at(-1)];
    this.#setStage('preflight', 'Checking that this backup belongs to the session', 0.7);
    let found = 0, counted = 0;
    for (const t of sample) {
      const res = await this.#take(t, 'pair');
      for (const id of t.lines) {
        const pr = res.get(id); if (!pr || pr.state === 'silent') continue;
        counted++; if (pr.state === 'exact' || pr.state === 'approx') found++;
      }
    }
    if (sig.aborted) return;
    this.preflight = { found, total: counted };
    if (counted && found / counted < PAIR_THRESHOLD) {
      this.#setStage('confirm', `Only ${found} of ${counted} tracks checked were found in this backup`, 0.7);
      const go = await new Promise((resolve) => { this.confirmWait = { resolve }; });
      if (!go || sig.aborted) return;
    }

    // 4. verify every take, in session order
    for (let i = 0; i < this.takes.length && !sig.aborted; i++) {
      const t = this.takes[i];
      this.#setStage('verifying', `Verifying take ${i + 1} of ${this.takes.length}`, 0.75 + 0.25 * (i / this.takes.length));
      await this.#take(t, 'verify', (p) => { this.progress = 0.75 + 0.25 * ((i + p) / this.takes.length); });
    }
    if (sig.aborted) return;
    this.summary = this.#summary();
    this.#setStage('done', 'Verification complete', 1);
    this.onSave('verified');
  }

  /** Pairs (and in verify mode walks) one take. Returns Map lineId → pair. */
  async #take(t, mode, onP = () => {}) {
    const ids = t.lines.filter((id) => this.lines[id].verify.state !== 'failed');
    const pairs = new Map();
    if (!ids.length) return pairs;
    let job = `tol 64\nmode ${mode}\n`;
    for (const b of this.backups) job += `backup ${b.idx} ${b.read ?? b.path}\nenv ${b.env}\n`;
    for (const id of ids) {
      const l = this.lines[id], h = this.hints.get(l.stem);
      job += h ? `track ${id} ${l.ch} ${h.b} ${h.ch} ${Math.round(h.K + l.tref)} ${l.file}\n` : `track ${id} ${l.ch} -1 0 0 ${l.file}\n`;
      if (mode === 'verify') { l.verify = { state: 'running', p: 0 }; l.segs = []; l.events = []; l.holes = []; }
    }
    this.changed();
    const done = new Set();
    const r = await runEngine(['take'], {
      stdin: job, signal: this.abort.signal,
      onLine: (o) => {
        if (o.p !== undefined) {
          if (mode === 'verify') { for (const id of ids) if (!done.has(id)) this.lines[id].verify.p = o.p; onP(o.p); this.changed(); }
          return;
        }
        const l = this.lines[o.t]; if (!l) return;
        if (o.error) { l.verify = { state: 'failed', p: 1, reason: `Can’t read this file: ${o.error}` }; done.add(o.t); return; }
        if (o.hole) { if (mode === 'verify') { l.holes.push({ ...o.hole, covered: this.#coveredBy(l, o.hole.start, o.hole.len) }); } return; }
        if (o.pair) {
          pairs.set(o.t, o.pair);
          if (mode !== 'verify') return;
          l.pair = o.pair;
          const s = o.pair.state;
          // not walked against the backup: its own dropouts still count
          const walked = s === 'exact' || (s === 'silent' && o.pair.hinted);
          if (!walked && l.holes.length) { l.verify = { state: classify(l), p: 1 }; done.add(o.t); }
          else if (s === 'none') { l.verify = { state: 'notfound', p: 1 }; done.add(o.t); }
          else if (s === 'silent' && !o.pair.hinted) { l.verify = { state: 'silent', p: 1 }; done.add(o.t); }
          else if (s === 'approx') { l.verify = { state: 'approx', p: 1 }; done.add(o.t); }
          return;
        }
        if (o.seg) { l.segs.push(o.seg); return; }
        if (o.ev) {
          const e = o.ev; if (FIXABLE.has(e.kind) && tooShort(e)) e.kind = 'master_differs';
          if (FIXABLE.has(e.kind)) e.covered = this.#coveredBy(l, e.start, e.len);
          l.events = dropShadowed([...l.events, e]); return;
        }
        if (o.done) {
          done.add(o.t);
          l.verify = { state: classify(l), p: 1, compared: o.done.compared };
          this.changed();
        }
      },
    });
    if (this.abort.signal.aborted) return pairs;
    if (mode === 'verify') for (const id of ids) if (!done.has(id)) this.lines[id].verify = { state: 'failed', p: 1, reason: r.code ? `The check stopped (engine exit ${r.code})` : 'The check stopped before this track was finished' };
    // hints for the next takes: the same microphone sits on the same backup channel, K = backup − session position
    for (const [id, pr] of pairs) {
      const l = this.lines[id]; if (pr.state !== 'exact') continue;
      const off = mode === 'verify' && l.segs.length ? l.segs.at(-1).off : pr.off;
      this.hints.set(l.stem, { b: pr.backup, ch: pr.ch, K: off - l.tref });
    }
    this.changed();
    return pairs;
  }

  /** The clip already in <session>/Reconciled Audio that replaces [start, start+len) of this line, by name. */
  #coveredBy(l, start, len) {
    this.existing ??= written(this.sessionDir);
    const a = l.tref + start, b = a + len;
    // the newest clip over it: the one on top in Pro Tools
    const hit = this.existing.filter((c) => c.base === l.base && c.tref <= a && c.tref + c.frames >= b).sort((x, y) => String(y.written).localeCompare(String(x.written)))[0];
    return hit ? hit.name : null;
  }

  summaryNow() { return this.#summary(); }
  #summary() {
    const c = { clean: 0, repaired: 0, errors: 0, differs: 0, backupErrors: 0, notfound: 0, silent: 0, approx: 0, failed: 0 };
    for (const l of this.lines) c[l.verify.state] = (c[l.verify.state] ?? 0) + 1;
    return { ...c, total: this.lines.length };
  }

  // ---------------------------------------------------------------------------------------------- repairs
  canReconcile(l) { return l && l.verify.state === 'errors' && (openHoles(l).length || l.events.some((e) => FIXABLE.has(e.kind) && !e.covered)) && ['none', 'failed'].includes(l.repair.state); }
  canRepairBackup(l) { return l && ['errors', 'differs', 'backupErrors'].includes(l.verify.state) && l.events.some((e) => BACKUP_KINDS.has(e.kind)) && ['none', 'failed'].includes(l.backupRepair.state); }

  reconcile(id) { const l = this.lines[id]; if (!this.canReconcile(l)) return false; l.repair = { state: 'queued', p: 0, files: [], reason: '' }; this.queue.push({ id, kind: 'master' }); this.#work(); return true; }
  repairBackup(id) { const l = this.lines[id]; if (!this.canRepairBackup(l)) return false; l.backupRepair = { state: 'queued', p: 0, files: [], reason: '' }; this.queue.push({ id, kind: 'backup' }); this.#work(); return true; }
  reconcileAll(includeBackup) {
    let n = 0;
    for (const l of this.lines) { if (this.reconcile(l.id)) n++; if (includeBackup && this.repairBackup(l.id)) n++; }
    return n;
  }

  async #work() {
    if (this.working) return;
    this.working = true; this.reconcilePass = { written: 0, active: true, finished: false };
    this.changed();
    try {
      for (let job; (job = this.queue.shift()) && !this.abort.signal.aborted; ) {
        const l = this.lines[job.id];
        if ((job.kind === 'master' ? l.repair : l.backupRepair).state !== 'queued') continue;   // done with its stereo partner
        try { if (job.kind === 'master') await this.#reconcileLine(l); else await this.#repairBackupLine(l); }
        catch (e) { const r = job.kind === 'master' ? l.repair : l.backupRepair; r.state = 'failed'; r.reason = e.message; this.log(`repair failed: ${e.stack || e}`); }
        this.changed();
      }
    } finally {
      this.working = false;
      this.reconcilePass = { ...this.reconcilePass, active: false, finished: true, at: Date.now() };
      if (!this.abort.signal.aborted) this.onSave('reconciled');
      this.changed();
    }
  }

  /** One repair clip, retried when the write or its check fails (not when the backup can't help). */
  async #clip(jobText, onP) {
    let last = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const r = await runEngine(['repair'], { stdin: jobText, signal: this.abort.signal, onLine: (o) => { if (o.p !== undefined) onP(o.p); } });
      last = r.lines.at(-1) ?? { ok: false, reason: r.stderr || 'the engine gave no answer' };
      if (last.ok || last.unable || this.abort.signal.aborted) return last;
      this.log(`repair attempt ${attempt} failed: ${last.reason}`);
    }
    return last;
  }

  #backupOf(l) { return this.backups.find((b) => b.idx === l.pair?.backup); }

  /** The other side of a stereo recording (Pro Tools' "<track>_<NN> L" / " R"), from the same take. */
  partner(l) {
    if (!l.side || !/^[LR]$/.test(l.side)) return null;
    const want = l.side === 'L' ? 'R' : 'L';
    return this.lines.find((x) => x !== l && x.take === l.take && x.track === l.track && x.side === want && x.verify.state !== 'failed') ?? null;
  }

  /** Repairs a track, and its stereo partner over the same stretches (Pro Tools places both sides together). */
  async #reconcileLine(l) {
    const partner = this.partner(l);
    const members = partner ? (l.side === 'L' ? [l, partner] : [partner, l]) : [l];
    const plan = members.map((m) => {
      const misses = m.events.filter((e) => e.kind === 'backup_missing' || e.kind === 'backup_skip').map((e) => [e.start, e.start + e.len]);
      const holes = openHoles(m);
      // a dropout is filled by `fill` (placed by the audio around it, any level); the walk's span for it is the same fault
      const spans = m.events.filter((e) => FIXABLE.has(e.kind) && !e.covered).map((e) => [e.start, e.start + e.len]).filter((s) => !holes.some((h) => overlaps(s, h)));
      const unfixable = m.events.filter((e) => e.kind === 'master_skip').map(() => 'the master is missing audio the backup has (it can’t be filled in place)');
      const good = [];
      for (const s of spans) (misses.some((x) => overlaps(s, x)) ? unfixable.push('the backup has no audio there either') : good.push(s));
      const fixing = m.verify.state === 'errors' && ['queued', 'none', 'failed'].includes(m.repair.state);
      return { m, misses, holes: fixing ? holes : [], good: fixing ? good : [], unfixable: fixing ? unfixable : [], fixing, fixed: 0, estimated: 0, notes: [] };
    });
    for (const p of plan) if (p.fixing) { p.m.repair = { state: 'running', p: 0, files: p.m.repair.files ?? [], reason: '' }; }
    this.changed();
    const ref = plan.find((p) => this.#backupOf(p.m));
    if (!ref && !plan.some((p) => p.holes.length)) { for (const p of plan) if (p.fixing) { p.m.repair.state = 'unable'; p.m.repair.reason = 'This track’s place in the backup isn’t known.'; } return; }
    const frames = Math.min(...members.map((m) => m.frames));
    const regs = regions(plan.flatMap((p) => [...p.good, ...p.holes]), HANDLE_S * l.rate, frames);
    const outDir = path.join(this.sessionDir, 'Reconciled Audio');
    fs.mkdirSync(outDir, { recursive: true });
    const setP = (v) => { for (const p of plan) if (p.fixing) p.m.repair.p = v; this.changed(); };
    for (let k = 0; k < regs.length; k++) {
      const [cs, ce] = regs[k];
      const group = `${l.take}|${l.track}|${l.side ? 'st' : l.id}|${cs}`;
      const written = []; let fail = null;
      for (let j = 0; j < plan.length && !fail; j++) {
        const p = plan[j], m = p.m, inside = p.good.filter((s) => overlaps(s, [cs, ce])), hin = p.holes.filter((s) => overlaps(s, [cs, ce]));
        if (hin.length) {
          // dropouts (and any other silence of this track in the same stretch): the fill finds the backup's copy itself
          const res = await this.#fill(m, [...hin, ...inside].sort((x, y) => x[0] - y[0]), cs, ce, (v) => setP((k + (j + v) / plan.length) / regs.length));
          if (!res.ok) { fail = res; break; }
          p.estimated += res.estimate; p.notes.push(...res.notes);
          written.push({ p, file: { path: res.path, start: cs, end: ce, tref: m.tref + cs, frames: ce - cs, group, side: m.side, track: m.track, spans: res.backup + res.estimate,
            kinds: res.estimate ? ['dropout', 'estimated'] : ['dropout'] } });
          for (const x of res.unfilled) p.unfixable.push(x);
          continue;
        }
        if (inside.length && !this.#backupOf(m)) { fail = { reason: 'this track’s place in the backup isn’t known', unable: true }; break; }
        const rb = this.#backupOf(m) ? m : ref?.m ?? plan.find((q) => this.#backupOf(q.m))?.m;
        const b = rb ? this.#backupOf(rb) : null, bch = rb?.pair.ch;
        if (!b) {                                                   // a stereo partner with nothing to fix and no backup: a plain copy of the master
          const out = freeName(outDir, m.base, 'R', this.outputs);
          const res = await this.#fill(m, [], cs, ce, () => {}, out);
          if (!res.ok) { fail = res; break; }
          written.push({ p, file: { path: res.path, start: cs, end: ce, tref: m.tref + cs, frames: ce - cs, group, side: m.side, track: m.track, spans: 0, kinds: [] } });
          continue;
        }
        const out = freeName(outDir, m.base, 'R', this.outputs);
        let job = `master ${m.ch} ${m.file}\nbackup ${bch} ${b.read ?? b.path}\n`;
        for (const s of m.segs) job += `seg ${s.at} ${s.off}\n`;
        for (const [x, z] of p.misses) job += `miss ${x} ${z - x}\n`;
        for (const [x, z] of inside) job += `span ${x} ${z - x}\n`;
        job += `clip ${cs} ${ce}\nmode master\ntref ${m.tref + cs}\nout ${out}\n`;
        const res = await this.#clip(job, (v) => setP((k + (j + v) / plan.length) / regs.length));
        if (!res.ok) { this.outputs.delete(out); fail = res; break; }
        written.push({ p, file: { path: out, start: cs, end: ce, tref: m.tref + cs, frames: ce - cs, group, side: m.side, track: m.track, spans: inside.length,
          kinds: [...new Set(m.events.filter((e) => FIXABLE.has(e.kind) && overlaps([e.start, e.start + e.len], [cs, ce])).map((e) => e.kind))] } });
      }
      if (fail) {
        for (const w of written) { try { fs.rmSync(w.file.path); } catch {} this.outputs.delete(w.file.path); }
        for (const p of plan) { const n = [...p.good, ...p.holes].filter((s) => overlaps(s, [cs, ce])).length; for (let i = 0; i < n; i++) p.unfixable.push(fail.reason || 'the clip could not be written'); }
        continue;
      }
      for (const w of written) { w.p.m.repair.files.push(w.file); w.p.fixed += w.file.spans; }
      try { record(this.sessionDir, written.map((w) => w.file)); } catch (e) { this.log(`couldn’t note the clip for import: ${e.message}`); }
      this.reconcilePass.written++;
    }
    for (const p of plan) {
      if (!p.fixing) continue;
      const R = p.m.repair; R.p = 1;
      const est = p.estimated ? `; ${p.estimated} of them estimated from the audio either side (${[...new Set(p.notes)].join('; ')}): a close guess, not the original audio` : '';
      if (!p.unfixable.length) { R.state = 'done'; R.reason = `${p.fixed} section${p.fixed === 1 ? '' : 's'} filled and checked${p.estimated === p.fixed ? '' : ' (from the backup, sample-exact' + (p.estimated ? ', where it has them)' : ')')}${est}`; continue; }
      R.state = 'unable';
      const why = [...new Set(p.unfixable)].join('; ');
      R.reason = p.fixed ? `Fixed ${p.fixed} of ${p.fixed + p.unfixable.length} sections${est}. The rest: ${why}.` : `${why[0].toUpperCase()}${why.slice(1)}.`;
    }
  }

  /** Where line m's audio may sit in the backup near master sample `at`: its own place, the place its microphone had
   *  in other takes, then every backup channel at the place the take's sample-exact tracks have (a multitrack card
   *  records all its files together). [{ b, ch, off }] (backup = master + off), best first, no repeats. */
  #candidates(m, at) {
    const out = [], seen = new Set();
    const add = (b, ch, off) => { if (!b || off === undefined || Number.isNaN(off)) return; const k = `${b.idx}|${ch}|${Math.round(off / 512)}`; if (seen.has(k)) return; seen.add(k); out.push({ b, ch, off: Math.round(off) }); };
    const offAt = (x) => { let o = x.pair?.off; for (const s of x.segs ?? []) if (s.at <= at) o = s.off; return o; };
    if (m.pair && ['exact', 'approx', 'silent'].includes(m.pair.state) && m.pair.backup !== undefined) add(this.#backupOf(m), m.pair.ch, offAt(m));
    const h = this.hints?.get(m.stem); if (h) add(this.backups.find((b) => b.idx === h.b), h.ch, h.K + m.tref);
    const fam = this.lines.filter((x) => x !== m && x.take === m.take && x.pair?.state === 'exact');
    const offs = [...new Set(fam.map(offAt).filter((o) => o !== undefined))];
    for (const off of offs) for (const b of this.backups) for (let c = 0; c < (b.info?.channels ?? 1); c++) add(b, c, off);
    return out;
  }

  /** One clip of line m over [cs, ce) with `holes` filled (from a backup, else estimated up to 10 ms); checked on disk. */
  async #fill(m, holes, cs, ce, onP, fixedOut) {
    const tmp = fixedOut ?? path.join(this.sessionDir, 'Reconciled Audio', `.${m.base}.fill.wav`);
    let job = `master ${m.ch} ${m.file}\n`;
    for (const [a, b] of holes) job += `hole ${a} ${b - a}\n`;
    if (!holes.length) job += `hole ${cs} 0\n`;
    const cands = holes.length ? this.#candidates(m, holes[0][0]) : [];
    for (const c of cands) job += `cand ${c.ch} ${c.off} ${FILL_RADIUS} ${c.b.read ?? c.b.path}\n`;
    job += `clip ${cs} ${ce}\ntref ${m.tref + cs}\nout ${tmp}\n`;
    if (!holes.length) {                                         // a plain copy: the repair command with nothing to replace
      const b = this.backups[0];
      const r = await this.#clip(`master ${m.ch} ${m.file}\nbackup 0 ${b.read ?? b.path}\nclip ${cs} ${ce}\nmode master\ntref ${m.tref + cs}\nout ${tmp}\n`, onP);
      return r.ok ? { ok: true, path: tmp, backup: 0, estimate: 0, notes: [], unfilled: [] } : r;
    }
    let last = null; const per = [];
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      per.length = 0;
      const r = await runEngine(['fill'], { stdin: job, signal: this.abort.signal, onLine: (o) => { if (o.p !== undefined) onP(o.p); if (o.hole) per.push(o.hole); } });
      last = r.lines.at(-1) ?? { ok: false, reason: r.stderr || 'the engine gave no answer' };
      if (last.ok || last.unable || this.abort.signal.aborted) break;
      this.log(`fill attempt ${attempt} failed: ${last.reason}`);
    }
    if (!last.ok) return { ok: false, unable: !!last.unable, reason: last.reason };
    const final = freeName(path.join(this.sessionDir, 'Reconciled Audio'), m.base, last.estimate ? 'E' : 'R', this.outputs);
    fs.renameSync(tmp, final);
    const notes = per.filter((h) => h.source === 'estimate').map((h) => h.same ? 'the backup has the same hole' : 'no backup copy of it was found');
    const unfilled = per.filter((h) => h.source === 'none').map((h) => h.why);
    this.log(`fill ${path.basename(final)}: ${per.map((h) => `${h.start}+${h.len} ${h.source}${h.ch !== undefined ? ` (${path.basename(cands[h.cand].b.path)} ch ${h.ch}, off ${h.off})` : ''}`).join('; ')}`);
    return { ok: true, path: final, backup: last.backup, estimate: last.estimate, notes, unfilled };
  }

  async #repairBackupLine(l) {
    const R = l.backupRepair; R.state = 'running'; R.p = 0; this.changed();
    const b = this.#backupOf(l);
    if (!b) { R.state = 'unable'; R.reason = 'This track’s place in the backup isn’t known.'; return; }
    // the master's own faults can't stand in for the backup's
    const masterBad = l.events.filter((e) => MASTER_KINDS.has(e.kind)).map((e) => [e.start, e.start + Math.max(e.len, 1)]);
    const bad = l.events.filter((e) => BACKUP_KINDS.has(e.kind)).map((e) => [e.start, e.start + Math.max(e.len, e.kind === 'backup_skip' ? e.amount ?? 0 : 0, 1)]);
    const regs = regions(bad, HANDLE_S * l.rate, l.frames);
    const outDir = path.join(this.sessionDir, 'Repaired Backup');
    fs.mkdirSync(outDir, { recursive: true });
    const bBase = path.basename(b.path).replace(AUDIO, '');
    let fixed = 0; const unable = [];
    for (let k = 0; k < regs.length; k++) {
      const [cs, ce] = regs[k];
      if (masterBad.some((m) => overlaps(m, [cs, ce]))) { unable.push('the master has its own fault in that stretch'); continue; }
      const out = freeName(outDir, `${bBase} - ${l.base}`, 'B', this.outputs);
      const job = `master ${l.ch} ${l.file}\nbackup ${l.pair.ch} ${b.read ?? b.path}\nclip ${cs} ${ce}\nmode backup\ntref ${l.tref + cs}\nout ${out}\n`;
      const res = await this.#clip(job, (p) => { R.p = (k + p) / regs.length; this.changed(); });
      if (res.ok) { R.files.push({ path: out, start: cs, end: ce, tref: l.tref + cs }); fixed++; }
      else { this.outputs.delete(out); unable.push(res.reason || 'the clip could not be written'); }
    }
    R.p = 1;
    if (!unable.length) { R.state = 'done'; R.reason = `${fixed} backup section${fixed === 1 ? '' : 's'} rebuilt from the master (in Repaired Backup)`; return; }
    R.state = 'unable'; R.reason = `${fixed ? `Rebuilt ${fixed} of ${fixed + unable.length}. The rest: ` : ''}${[...new Set(unable)].join('; ')}.`;
  }

  // ------------------------------------------------------------------------------------------- save points
  /** Everything needed to carry on after a finished verification (or reconcile), as plain data. */
  snapshot() {
    const keys = ['id', 'masterChosen', 'backupDir', 'audioDir', 'sessionDir', 'stage', 'stageText', 'progress', 'preflight', 'summary',
      'lines', 'takes', 'backups', 'silentDecision', 'reconcilePass', 'driveSpeed', 'copyOffer', 'copiedTo'];
    const o = Object.fromEntries(keys.map((k) => [k, this[k]]));
    o.hints = [...(this.hints ?? new Map())]; o.outputs = [...this.outputs]; o.savedAt = Date.now();
    return o;
  }
  static restore(o, opts) {
    const s = new Scan({ ...opts, master: o.masterChosen, backup: o.backupDir });
    for (const [k, v] of Object.entries(o)) if (!['hints', 'outputs', 'savedAt'].includes(k)) s[k] = v;
    s.hints = new Map(o.hints ?? []); s.outputs = new Set(o.outputs ?? []);
    // a repair cut short by the quit is offered again
    for (const l of s.lines) for (const r of [l.repair, l.backupRepair]) if (['queued', 'running'].includes(r.state)) { r.state = 'none'; r.p = 0; }
    s.reconcilePass = { ...s.reconcilePass, active: false };
    for (const l of s.lines) if (['errors', 'differs', 'backupErrors', 'clean', 'repaired'].includes(l.verify.state) || (l.holes ?? []).length) {
      for (const e of l.events) if (FIXABLE.has(e.kind) && tooShort(e)) e.kind = 'master_differs';
      l.events = dropShadowed(l.events);
      l.verify = { ...l.verify, state: classify(l) };
    }
    if (s.summary) s.summary = s.summaryNow();
    s.restored = o.savedAt;
    return s;
  }

  // --------------------------------------------------------------------------------------------- the view
  view() {
    return {
      id: this.id, restored: this.restored ?? null, master: this.masterChosen, backup: this.backupDir, session: this.sessionDir,
      stage: this.stage, stageText: this.stageText, progress: this.progress, error: this.error,
      preflight: this.preflight, summary: this.summary,
      copyOffer: this.copyOffer ?? null, driveSpeed: this.driveSpeed ?? null, copiedTo: this.copiedTo ?? null, takes: this.takes.length, backupFiles: this.backups.length,
      silent: this.stage === 'done' ? this.silentFiles().map(({ name, take }) => ({ name, take })) : [], silentDecision: this.silentDecision ?? null,
      reconcile: { ...this.reconcilePass, queued: this.queue.length, working: this.working },
      lines: this.lines.map((l) => ({
        id: l.id, name: l.name, take: l.take ?? null, verify: l.deleted ? { state: 'deleted', p: 1 } : l.verify,
        pair: l.pair ? { state: l.pair.state, ch: l.pair.ch, backup: this.backups.find((b) => b.idx === l.pair.backup) ? path.basename(this.backups.find((b) => b.idx === l.pair.backup).path) : null } : null,
        master: this.#masterList(l), backup: this.#list(l, BACKUP_KINDS),
        canReconcile: this.canReconcile(l), canRepairBackup: this.canRepairBackup(l),
        repair: { state: l.repair.state, p: l.repair.p, reason: l.repair.reason, files: l.repair.files.length },
        backupRepair: { state: l.backupRepair.state, p: l.backupRepair.p, reason: l.backupRepair.reason, files: l.backupRepair.files.length },
      })),
    };
  }
  #masterList(l) {
    const holes = l.holes ?? [];
    const others = (h) => {
      const at = l.tref + h.start;
      return this.lines.filter((x) => x !== l && x.take === l.take && (x.holes ?? []).some((y) => Math.abs(x.tref + y.start - at) <= 48)).length;
    };
    const items = [...holes.filter((h) => !h.covered), ...holes.filter((h) => h.covered)].map((h) => describeHole(h, l.rate, others(h)));
    const evs = l.events.filter((e) => MASTER_KINDS.has(e.kind) && !holes.some((h) => overlaps([h.start, h.start + h.len], [e.start, e.start + Math.max(1, e.len)])));
    const all = [...items, ...evs.map((e) => describe(e, l.rate) + (e.covered ? ` (repaired: ${e.covered})` : ''))];
    return { count: all.length, items: all.slice(0, 6) };
  }
  #list(l, kinds) {
    const evs = l.events.filter((e) => kinds.has(e.kind));
    return { count: evs.length, items: evs.slice(0, 6).map((e) => describe(e, l.rate)) };
  }

  /** Recordings that are silent all through (nothing above −70 dBFS), one entry per file: every channel silent. */
  silentFiles() {
    const byFile = new Map();
    for (const l of this.lines) { if (!byFile.has(l.file)) byFile.set(l.file, []); byFile.get(l.file).push(l); }
    const out = [];
    for (const [file, ls] of byFile) {
      if (ls.some((l) => l.deleted)) continue;
      const silent = ls.every((l) => l.pair?.state === 'silent' && ['silent', 'clean'].includes(l.verify.state));
      if (silent) out.push({ file, name: path.basename(file).replace(AUDIO, ''), take: ls[0].take ?? null, track: ls[0].track });
    }
    return out.sort((a, b) => (a.take ?? 1e9) - (b.take ?? 1e9) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  /** Moves the chosen silent recordings to the Trash (never deletes outright). Returns { moved, failed }. */
  trashSilent(names, trashDir) {
    const want = new Set(names), moved = [], failed = [];
    for (const f of this.silentFiles().filter((x) => want.has(x.name))) {
      try {
        // macOS's own Trash (Put Back works; ~/.Trash itself is closed to apps); a plain folder in tests
        if (!trashDir && fs.existsSync('/usr/bin/trash')) execFileSync('/usr/bin/trash', [f.file]);
        else {
          trashDir ||= path.join(os.homedir(), '.Trash');
          let dest = path.join(trashDir, path.basename(f.file));
          for (let k = 2; fs.existsSync(dest); k++) dest = path.join(trashDir, `${path.basename(f.file, path.extname(f.file))} ${k}${path.extname(f.file)}`);
          fs.renameSync(f.file, dest);
        }
        for (const l of this.lines) if (l.file === f.file) l.deleted = true;
        moved.push(f.name);
      } catch (e) { failed.push({ name: f.name, reason: e.code === 'EXDEV' ? 'it is on another disk than the Trash' : e.message }); }
    }
    this.silentDecision = moved.length ? 'deleted' : this.silentDecision;
    this.changed();
    return { moved, failed };
  }


}
