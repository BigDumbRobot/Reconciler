// Puts Reconcile's repair clips into the Pro Tools session, at their exact sample, through PTSL.
//
// The user chooses (user, Dec 20): the corrected audio on NEW tracks ("<track> Reconciled"), or MATCHED onto the
// session's tracks the way Setup Sheets' Import / Match does it: the chosen track, else the same name (case, spaces
// and punctuation aside), else the most alike name (likeness ≥ 0.6, the most alike pairs first, one track each),
// else a new track. The page shows the match and lets the user change any row's "Into".
//
// How: CId_Import to the clip list (no track), CId_GetClipList for the clip ids, CId_SpotClipsByID onto the
// destination track at the clip's session position, and a marker on that track. If Pro Tools doesn't list the clips,
// they are imported onto scratch tracks instead (lib/blocks/ptsl-client/PTSL-NOTES.md, "Placing audio at an exact
// sample"), spotted from there, and only those scratch tracks are deleted.
//
// Refused unless Pro Tools is stopped (checked before every change) and the open session is the one checked.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PtslClient, PtslError, loadSchema } from '../lib/blocks/ptsl-client/client.mjs';
import { PRO_TOOLS_PROCESS } from './engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO_TOOLS = '/Applications/Pro Tools.app';
const TRACKS = { track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }] };
const NAME_MAX = 31;

export class ImportRefused extends Error {}

// ---- names: from Setup Sheets (array-crew server/src/studio/planner.js), kept identical
const lc = (s) => String(s ?? '').toLowerCase();
const norm = (s) => lc(s).replace(/[^a-z0-9]/g, '');
const SIDE_NAMES = { L: ['L', 'Left', 'Lt'], R: ['R', 'Right', 'Rt'] };
const digits = (s) => (String(s).match(/\d+/g) || []).join(',');
function similar(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (digits(a) !== digits(b)) return 0;
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) || 0) + 1); return m; };
  const gx = grams(x), gy = grams(y); let both = 0;
  for (const [g, n] of gx) both += Math.min(n, gy.get(g) || 0);
  return (2 * both) / Math.max(1, x.length - 1 + y.length - 1);
}
const wordsOf = (s) => lc(s).split(/[^a-z0-9]+/).filter((w) => w && !/^\d+$/.test(w));
const SIDE = { l: 'l', left: 'l', r: 'r', right: 'r' };
const sideOf = (s) => wordsOf(s).map((w) => SIDE[w]).find(Boolean) || null;
const sameWord = (v, w) => v === w || (Math.min(v.length, w.length) >= 3 && (v.startsWith(w) || w.startsWith(v)));
/** How alike two track names are, 0 to 1. Never: different numbers ("Tom 1" / "Tom 2") or sides ("OH L" / "OH R"). */
export function likeness(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const da = digits(a), db = digits(b);
  if (da && db && da !== db) return 0;
  const sa = sideOf(a), sb = sideOf(b);
  if (sa && sb && sa !== sb) return 0;
  const wa = wordsOf(a).map((w) => SIDE[w] || w), wb = wordsOf(b).map((w) => SIDE[w] || w);
  const inside = (p, q) => p.length > 0 && p.every((w) => q.some((v) => sameWord(v, w)));
  let score = similar(a.replace(/\d+/g, ''), b.replace(/\d+/g, ''));
  if (inside(wa, wb) || inside(wb, wa)) score = Math.max(score, 0.6 + (0.3 * Math.min(wa.length, wb.length)) / Math.max(wa.length, wb.length));
  if (da !== db) score -= 0.1;
  return Math.max(0, Math.min(0.99, score));
}
const BEST = 0.6;

/** Track width from PTSL's format name (TF_Mono / TFormat_Stereo ...): 1, 2, or 0 for anything else. */
export const widthOf = (format) => (/Stereo$/.test(String(format)) ? 2 : /Mono$/.test(String(format)) ? 1 : 0);
const isAudio = (t) => /Audio(Track)?$/.test(String(t.type ?? 'TT_Audio'));

/**
 * rows: [{ key, track, width }]; tracks: the session's [{ name, id, width }]; chosen: { [key]: trackName | 'new' }.
 * Returns rows with { dest: trackName | 'new', how: 'chosen' | 'same name' | 'close name' | 'best match' |
 * 'new track (chosen)' | 'no match' } and problems for choices that can't stand.
 */
export function planMatch(rows, tracks, chosen = {}) {
  const pool = tracks.filter((t) => t.width > 0);
  const claimed = new Map(), problems = [];
  const out = rows.map((r) => ({ ...r, dest: null, how: null }));
  const free = (t, r) => !claimed.has(t.name) && t.width === r.width;
  const claim = (r, t, how) => { claimed.set(t.name, r); r.dest = t.name; r.how = how; };
  // a stereo recording onto two mono tracks (a session that split it): "<track> L" and "<track> R"
  const claimSplit = (r, l, rt, how) => { claimed.set(l.name, r); claimed.set(rt.name, r); r.dest = `${l.name} + ${rt.name}`; r.split = [l.name, rt.name]; r.how = how; };
  const monoPair = (r) => {
    const side = (want) => pool.find((p) => p.width === 1 && !claimed.has(p.name) && SIDE_NAMES[want].some((w) => norm(p.name) === norm(`${r.track} ${w}`)));
    const l = side('L'), rt = side('R');
    return l && rt ? [l, rt] : null;
  };
  for (const r of out) {
    const c = chosen[r.key];
    if (c === undefined) continue;
    if (c === 'new') { r.dest = 'new'; r.how = 'new track (chosen)'; continue; }
    if (String(c).startsWith('split:')) {
      const [a, b] = String(c).slice(6).split('|'), l = pool.find((p) => p.name === a), rt = pool.find((p) => p.name === b);
      if (r.width !== 2 || !l || !rt || l.width !== 1 || rt.width !== 1) { problems.push(`“${r.track}”: “${a}” and “${b}” aren’t two mono tracks for its two sides`); continue; }
      if (claimed.has(l.name) || claimed.has(rt.name)) { problems.push(`“${claimed.has(l.name) ? l.name : rt.name}” is picked for two tracks`); continue; }
      claimSplit(r, l, rt, 'chosen'); continue;
    }
    const t = pool.find((p) => p.name === c);
    if (!t) { problems.push(`“${r.track}”: the session has no track “${c}”`); continue; }
    if (t.width !== r.width) { problems.push(`“${r.track}” is ${r.width === 2 ? 'stereo' : 'mono'}, “${c}” isn’t`); continue; }
    if (claimed.has(t.name)) { problems.push(`“${t.name}” is picked for two tracks`); continue; }
    claim(r, t, 'chosen');
  }
  for (const r of out.filter((x) => !x.dest)) { const t = pool.find((p) => free(p, r) && lc(p.name) === lc(r.track)); if (t) claim(r, t, 'same name'); }
  for (const r of out.filter((x) => !x.dest)) { const t = pool.find((p) => free(p, r) && norm(p.name) === norm(r.track)); if (t) claim(r, t, 'same name'); }
  for (const r of out.filter((x) => !x.dest && x.width === 2)) { const pr = monoPair(r); if (pr) claimSplit(r, ...pr, 'same name'); }
  const cands = [];
  for (const [ri, r] of out.entries()) if (!r.dest) for (const [i, p] of pool.entries()) if (free(p, r)) {
    const sc = likeness(p.name, r.track);
    if (sc >= BEST) cands.push({ r, p, sc, ri, i });
  }
  cands.sort((a, b) => b.sc - a.sc || a.ri - b.ri || a.i - b.i);
  for (const { r, p, sc } of cands) if (!r.dest && free(p, r)) claim(r, p, sc >= 0.8 ? 'close name' : 'best match');
  for (const r of out) if (!r.dest) { r.dest = 'new'; r.how = 'no match'; }
  return { rows: out, problems };
}

/** The import's rows: one per source track (and width), from the clip groups. */
export function rowsOf(groups) {
  const m = new Map();
  for (const g of groups) {
    const key = `${g.track}|${g.files.length}`;
    if (!m.has(key)) m.set(key, { key, track: g.track, width: g.files.length, clips: 0 });
    m.get(key).clips++;
  }
  return [...m.values()];
}

// ---- Pro Tools
/** Avid's schema, read from the installed Pro Tools (never shipped): extracted once per Pro Tools version. */
/** The Pro Tools that is running (any edition, e.g. Pro Tools Developer), else the one in Applications. */
export function runningProTools() {
  try {
    const pid = execFileSync('/usr/bin/pgrep', ['-f', PRO_TOOLS_PROCESS]).toString().trim().split('\n')[0];
    const cmd = execFileSync('/bin/ps', ['-o', 'command=', '-p', pid]).toString();
    const m = /^(.*?Pro Tools[^/]*\.app)\//.exec(cmd);
    if (m) return m[1];
  } catch {}
  return PRO_TOOLS;
}

export async function schemaFor(dir, proTools) {
  proTools ??= runningProTools();
  fs.mkdirSync(dir, { recursive: true });
  let version = null;
  try { version = execFileSync('defaults', ['read', `${proTools}/Contents/Info`, 'CFBundleShortVersionString']).toString().trim(); } catch {}
  if (!version) throw new ImportRefused('Pro Tools isn’t installed in Applications.');
  if (!fs.readdirSync(dir).some((f) => f.startsWith(`ptsl-${version}`) && f.endsWith('.desc'))) {
    await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [path.join(HERE, '..', 'lib', 'blocks', 'ptsl-client', 'extract-schema.mjs'), proTools, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; c.stderr.on('data', (d) => { err += d; });
      c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Couldn’t read Pro Tools’ scripting schema: ${err.trim().split('\n').at(-1)}`))));
      c.on('error', reject);
    });
  }
  return loadSchema(dir, version);
}

// Pro Tools requires a place for every audio import, even into the clip list (it then ignores it)
const AT_START = { location_type: 'SLType_Start', location_options: 'TOOptions_Samples', location: { location: '0', time_type: 'TLType_Samples' } };

export async function assertStopped(ptsl) {
  let r;
  try { r = await ptsl.call('CId_GetTransportState'); }
  catch (e) { throw new ImportRefused(e instanceof PtslError && /NoOpenedSession/.test(e.message) ? 'No session is open in Pro Tools.' : `Pro Tools didn’t say whether it is stopped (${e.message}).`); }
  if (!/TransportStopped$/.test(String(r.current_setting ?? ''))) throw new ImportRefused('Pro Tools is playing or recording. Stop it, then import again.');
}

export async function pages(ptsl, cid, keys, body = {}) {
  const out = [];
  for (let offset = 0; ; ) {
    const r = await ptsl.call(cid, { ...body, pagination_request: { limit: 100, offset } });
    const list = keys.map((k) => r[k]).find(Array.isArray) ?? [];
    out.push(...list);
    offset += list.length;
    // a full page means there may be more, whatever total Pro Tools reports (it can leave it out)
    const total = Number(r.pagination_response?.total ?? 0);
    if (!list.length || (list.length < 100 && offset >= total)) return out;
  }
}
async function trackList(ptsl) {
  return ((await ptsl.call('CId_GetTrackList', TRACKS)).track_list ?? []).map((t) => ({ name: t.name, id: t.id, width: isAudio(t) ? widthOf(t.format) : 0 }));
}
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** Connects, and checks that the session Reconcile checked is the one open. The caller closes it. */
export async function connect({ schemaDir, sessionDir, address, proTools, schema }) {
  schema ??= await schemaFor(schemaDir, proTools);
  let ptsl;
  try { ptsl = await PtslClient.open({ schema, address, company: 'Arraymusic', app: 'Reconciler', timeoutMs: 20000 }); }
  catch { throw new ImportRefused('Pro Tools isn’t open, or isn’t ready for scripting. Open the session in Pro Tools, then import again.'); }
  try {
    let sp = '';
    try { sp = (await ptsl.call('CId_GetSessionPath')).session_path?.path ?? ''; }
    catch (e) { throw new ImportRefused(/NoOpenedSession/.test(e.message) ? 'No session is open in Pro Tools.' : e.message); }
    if (!sp || !same(path.dirname(sp), sessionDir)) throw new ImportRefused(`The session open in Pro Tools isn’t the one checked (${path.basename(sessionDir)}). Open it, then import again.`);
    return ptsl;
  } catch (e) { ptsl.close(); throw e; }
}

/** Which session Pro Tools has open: 'this', 'other', 'none' (not running, or no session) or 'unknown'. Reads only. */
export async function openSession({ schemaDir, sessionDir, address, proTools }) {
  if (!address) { try { execFileSync('/usr/bin/pgrep', ['-f', PRO_TOOLS_PROCESS], { stdio: 'ignore' }); } catch { return 'none'; } }
  let ptsl;
  try { ptsl = await PtslClient.open({ schema: await schemaFor(schemaDir, proTools), address, company: 'Arraymusic', app: 'Reconciler', timeoutMs: 5000 }); }
  catch { return 'unknown'; }
  try {
    const sp = (await ptsl.call('CId_GetSessionPath')).session_path?.path ?? '';
    return sp ? (same(path.dirname(sp), sessionDir) ? 'this' : 'other') : 'none';
  } catch (e) { return /NoOpenedSession/.test(e.message) ? 'none' : 'unknown'; }
  finally { ptsl.close(); }
}

/** For the Match preview: the session's tracks, read only. */
export async function sessionTracks(o) {
  const ptsl = await connect(o);
  try { return await trackList(ptsl); } finally { ptsl.close(); }
}

function freeTrackName(base, taken) {
  const b = base.slice(0, NAME_MAX);
  if (!taken.has(lc(b))) return b;
  for (let k = 2; ; k++) { const s = ` ${k}`, n = `${base.slice(0, NAME_MAX - s.length)}${s}`; if (!taken.has(lc(n))) return n; }
}

/**
 * groups: [{ track, tref, frames, note, files: [path] }] (files: one for mono, L then R for stereo).
 * mode: 'new' | 'match'; chosen: the Match preview's choices ({ [row key]: trackName | 'new' }).
 * Returns { placed: [{ group, track }], unplaced: [{ group, reason }], created: [names] }.
 */
export async function importClips({ groups, mode, chosen = {}, log = () => {}, ...where }) {
  if (!groups.length) return { placed: [], unplaced: [], created: [] };
  const ptsl = await connect(where);
  try {
    await assertStopped(ptsl);
    let tracks = await trackList(ptsl);
    const rows = rowsOf(groups);
    const plan = mode === 'match' ? planMatch(rows, tracks, chosen) : { rows: rows.map((r) => ({ ...r, dest: 'new', how: 'new track (chosen)' })), problems: [] };
    if (plan.problems.length) throw new ImportRefused(plan.problems.join('. '));
    // new tracks first: "<track> Reconciled", mono or stereo like the recording
    const taken = new Set(tracks.map((t) => lc(t.name))), created = [];
    for (const r of plan.rows.filter((x) => x.dest === 'new')) {
      const name = freeTrackName(`${r.track} Reconciled`, taken);
      await assertStopped(ptsl);
      const res = await ptsl.call('CId_CreateNewTracks', { number_of_tracks: 1, track_name: name, track_format: r.width === 2 ? 'TF_Stereo' : 'TF_Mono',
        track_type: 'TT_Audio', track_timebase: 'TTB_Samples', insertion_point_position: 'TIPoint_Last' });
      const made = res.created_track_names?.[0] ?? name;
      taken.add(lc(made)); created.push(made); r.dest = made;
    }
    if (created.length) tracks = await trackList(ptsl);
    const byName = new Map(tracks.map((t) => [t.name, t]));
    // a split row's two mono tracks, L then R; otherwise the one track
    const destOf = new Map(plan.rows.map((r) => [r.key, r.split ? r.split.map((n) => byName.get(n)) : byName.get(r.dest)]));

    // the clips: to the clip list; onto scratch tracks only if Pro Tools doesn't list them that way
    const files = groups.flatMap((g) => g.files.map((f) => path.resolve(f)));
    const baseOf = (f) => path.basename(f).replace(/\.wav$/i, '');
    const findClips = async () => {
      const clips = await pages(ptsl, 'CId_GetClipList', ['clip_list', 'clips']);
      const m = new Map();
      for (const f of files) {
        const b = baseOf(f);
        // the clip named exactly like the file first; else a copy Pro Tools numbered ("….1")
        const c = clips.find((x) => x.clip_root_name === b || x.clip_full_name === b)
          ?? clips.filter((x) => [x.clip_root_name, x.clip_full_name].some((n) => String(n ?? '').replace(/\.(L|R|\d+)$/, '') === b)).at(-1);
        if (c) m.set(f, c.clip_id);
      }
      return m;
    };
    log(`importing ${files.length} clip file${files.length === 1 ? '' : 's'}`);
    // clips already in the session (an earlier import that stopped part way) are used as they are
    let ids = await findClips(), scratch = [];
    const toImport = files.filter((f) => !ids.has(f));
    if (toImport.length) {
      await assertStopped(ptsl);
      await ptsl.call('CId_Import', { import_type: 'IType_Audio', audio_data: { file_list: toImport, audio_operations: 'AOperations_AddAudio', destination: 'MD_ClipList', location: 'ML_SessionStart', location_data: AT_START } }, { timeoutMs: 180000 });
      // Pro Tools lists imported clips a moment after it answers: wait for them (up to 30 s) before anything else
      for (let i = 0; i < 30 && files.some((f) => !ids.has(f)); i++) { await new Promise((r) => setTimeout(r, 1000)); ids = await findClips(); }
    }
    if (files.some((f) => !ids.has(f))) {
      log('clips not in the clip list: importing onto scratch tracks');
      const known = new Set(tracks.map((t) => t.id));
      await assertStopped(ptsl);
      await ptsl.call('CId_Import', { import_type: 'IType_Audio', audio_data: { file_list: files.filter((f) => !ids.has(f)), audio_operations: 'AOperations_AddAudio', destination: 'MD_NewTrack', location: 'ML_SessionStart', location_data: AT_START } }, { timeoutMs: 180000 });
      scratch = (await trackList(ptsl)).filter((t) => !known.has(t.id));
      ids = await findClips();
    }

    // markers: numbers above the user's own
    let used = new Set();
    try { used = new Set((await pages(ptsl, 'CId_GetMemoryLocations', ['memory_locations'])).map((m) => m.number)); } catch {}
    const small = [...used].filter((n) => n < 10000);
    let next = (small.length ? Math.max(...small) : 0) + 1;
    const marker = () => { while (used.has(next)) next++; used.add(next); return next; };

    const placed = [], unplaced = [];
    for (const g of groups) {
      const dest = destOf.get(`${g.track}|${g.files.length}`);
      const clipIds = g.files.map((f) => ids.get(path.resolve(f)));
      if (!dest || (Array.isArray(dest) && dest.some((x) => !x))) { unplaced.push({ group: g, reason: 'its track couldn’t be made' }); continue; }
      if (clipIds.some((x) => !x)) { unplaced.push({ group: g, reason: 'Pro Tools didn’t list the imported clip' }); continue; }
      // [track, its clips]: the stereo pair onto one stereo track, or each side onto its own mono track
      const spots = Array.isArray(dest) ? dest.map((t, k) => [t, [clipIds[k]]]) : [[dest, clipIds]];
      try {
        for (const [t, src] of spots) {
          await assertStopped(ptsl);
          await ptsl.call('CId_SpotClipsByID', { src_clips: src, dst_track_id: t.id,
            dst_location_data: { location_type: 'SLType_Start', location_options: 'TOOptions_Samples', location: { location: String(g.tref), time_type: 'TLType_Samples' } } });
        }
        placed.push({ group: g, track: spots.map(([t]) => t.name).join(' + ') });
      } catch (e) {
        if (e instanceof ImportRefused) throw e;
        unplaced.push({ group: g, reason: e.message }); continue;
      }
      for (const [t] of spots) {
        try {
          await ptsl.call('CId_CreateMemoryLocation', { number: marker(), name: `Reconciled ${g.track}`, start_time: String(g.tref), end_time: String(g.tref + g.frames),
            time_properties: 'TP_Selection', reference: 'MLR_Absolute', location: 'MLC_Track', track_name: t.name, comments: g.note ?? '' });
        } catch (e) { log(`marker not added on ${t.name}: ${e.message}`); }
      }
    }
    if (scratch.length) {
      await assertStopped(ptsl);
      try { await ptsl.call('CId_DeleteTracks', { track_names: scratch.map((t) => t.name) }); }
      catch (e) { log(`scratch tracks left in the session: ${e.message}`); }
    }
    return { placed, unplaced, created };
  } finally { ptsl.close(); }
}
