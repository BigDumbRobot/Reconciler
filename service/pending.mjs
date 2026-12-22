// What Reconcile wrote into a session and whether it is in Pro Tools yet. The record lives with the audio, in
// "<session>/Reconciled Audio/.reconcile.json", so it outlasts the app: any corrected clip there that hasn't been
// imported is offered for import, whenever the session is chosen again.
//
//   record(sessionDir, [{ path, group, track, side, tref, frames, kinds }])   after a clip is written and checked
//   const groups = await pendingGroups(sessionDir)    clips not imported yet, grouped for the import
//   markImported(sessionDir, groups)                  after Pro Tools placed them
import fs from 'node:fs';
import path from 'node:path';
import { runEngine } from './engine.mjs';

const DIR = 'Reconciled Audio';
const manifestPath = (sessionDir) => path.join(sessionDir, DIR, '.reconcile.json');

function read(sessionDir) {
  try { const m = JSON.parse(fs.readFileSync(manifestPath(sessionDir), 'utf8')); return m && typeof m.files === 'object' ? m : { files: {} }; }
  catch { return { files: {} }; }
}
async function readAsync(sessionDir) {
  try { const m = JSON.parse(await fs.promises.readFile(manifestPath(sessionDir), 'utf8')); return m && typeof m.files === 'object' ? m : { files: {} }; }
  catch { return { files: {} }; }
}
function write(sessionDir, m) {
  const p = manifestPath(sessionDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(`${p}.part`, JSON.stringify(m, null, 1)); fs.renameSync(`${p}.part`, p);
}

export function record(sessionDir, clips) {
  const m = read(sessionDir);
  for (const c of clips) {
    const st = fs.statSync(c.path);
    m.files[path.basename(c.path)] = { group: c.group, track: c.track, side: c.side ?? '', tref: c.tref, frames: c.frames, kinds: c.kinds ?? [], size: st.size, written: new Date().toISOString(), imported: null };
  }
  write(sessionDir, m);
}

/** Every clip Reconciler wrote into this session (imported or not): [{ name, base, tref, frames }]. */
export function written(sessionDir) {
  const m = read(sessionDir);
  return Object.entries(m.files).map(([name, e]) => ({ name, base: name.replace(/_[RE]\d+\.wav$/i, ''), tref: e.tref, frames: e.frames, written: e.written ?? '' }))
    .filter((c) => fs.existsSync(path.join(sessionDir, DIR, c.name)));
}

export function markImported(sessionDir, groups) {
  const m = read(sessionDir), at = new Date().toISOString();
  for (const g of groups) for (const f of g.files) { const e = m.files[path.basename(f)]; if (e) e.imported = at; }
  write(sessionDir, m);
}

// "<track>_<NN>[ L|R]_R<k>.wav" (E: holds an estimate): the track name and side, for clips the record doesn't know (written elsewhere)
function fromName(name) {
  const base = name.replace(/_[RE]\d+\.wav$/i, '');
  const m = /^(.*)_(\d+)(?: ([LR]))?$/.exec(base);
  return m ? { track: m[1], side: m[3] ?? '' } : { track: base, side: '' };
}

/** Corrected clips in the session's Reconciled Audio folder that aren't in Pro Tools yet, grouped like importGroups. */
export async function pendingGroups(sessionDir) {
  const dir = path.join(sessionDir, DIR);
  let names = [];
  try { names = (await fs.promises.readdir(dir)).filter((n) => /\.wav$/i.test(n) && !n.startsWith('.')); } catch { return []; }
  const m = await readAsync(sessionDir), groups = new Map(), unknown = [];
  for (const n of names) {
    const e = m.files[n];
    if (e?.imported) continue;
    if (e) add(groups, e.group, { ...e, path: path.join(dir, n) });
    else unknown.push(n);
  }
  if (unknown.length) {
    const r = await runEngine(['probe', ...unknown.map((n) => path.join(dir, n))]);
    unknown.forEach((n, i) => {
      const p = r.lines[i]; if (!p?.ok) return;
      const { track, side } = fromName(n);
      add(groups, `${track}|${p.tref}|${p.frames}`, { track, side, tref: p.tref ?? 0, frames: p.frames ?? 0, kinds: [], path: path.join(dir, n) });
    });
  }
  return [...groups.values()].map((g) => ({
    track: g.track, tref: g.tref, frames: g.frames,
    files: g.items.sort((a, b) => a.side.localeCompare(b.side)).map((x) => x.path),
    note: noteOf(new Set(g.items.flatMap((x) => x.kinds))),
  })).sort((a, b) => a.tref - b.tref || a.track.localeCompare(b.track));
}
function noteOf(kinds) {
  const what = [...kinds].filter((k) => k !== 'estimated').map((k) => k.replace('master_', '')).join(', ') || 'stereo partner';
  return kinds.has('estimated') ? `Reconciler: ${what} filled (estimated where no backup has it)` : `Reconciler: ${what} repaired from the backup`;
}
function add(groups, key, item) {
  if (!groups.has(key)) groups.set(key, { track: item.track, tref: item.tref, frames: item.frames, items: [] });
  groups.get(key).items.push(item);
}
