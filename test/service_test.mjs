// Service test: the fixture session (test/make_fixture.py) through the real HTTP API, with a stand-in Pro Tools.
// Checks pairing, every fault and its colour, reconcile (stereo partner included), "unable", the backup repair,
// the import on new tracks and matched onto the session's tracks, and refusals while Pro Tools records.
//   node test/service_test.mjs        (needs the engine built: npm run engine; and a PTSL schema, see below)
// The schema is Avid's, read from Pro Tools (never in git): from PTSL_SCHEMA_DIR, ~/Library/Application Support/
// Reconcile/schema, or ~/array-crew/studio/schema. Without one, the import checks are skipped.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadSchema } from '../lib/blocks/ptsl-client/client.mjs';
import { startFakeProTools } from '../lib/blocks/ptsl-client/fake-pro-tools.mjs';
import { planMatch, likeness } from '../service/import.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const R = 48000;
let fails = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails++; };

// ---- the match rules (no service needed)
{
  const tracks = [{ name: 'Kick In', width: 1 }, { name: 'Snare Top', width: 1 }, { name: 'Overheads', width: 2 }, { name: 'Lead Vox', width: 1 }, { name: 'Tom 2', width: 1 }];
  const rows = [{ key: 'a', track: 'Kick', width: 1 }, { key: 'b', track: 'snare top', width: 1 }, { key: 'c', track: 'OH', width: 2 }, { key: 'd', track: 'Vox', width: 1 }, { key: 'e', track: 'Tom 1', width: 1 }];
  const p = planMatch(rows, tracks).rows;
  const by = Object.fromEntries(p.map((r) => [r.key, r]));
  check(by.b.dest === 'Snare Top' && by.b.how === 'same name', `match: same name, any case (${by.b.dest}, ${by.b.how})`);
  check(by.a.dest === 'Kick In', `match: "Kick" finds "Kick In" (${by.a.dest}, ${by.a.how})`);
  check(by.d.dest === 'Lead Vox', `match: "Vox" finds "Lead Vox" (${by.d.dest})`);
  check(by.e.dest === 'new' && by.e.how === 'no match', `match: "Tom 1" never goes onto "Tom 2" (${by.e.dest})`);
  check(by.c.dest === 'new', `match: a stereo recording never lands on a mono track, nothing alike: new (${by.c.dest})`);
  const chosen = planMatch(rows, tracks, { c: 'Overheads', a: 'new' }).rows;
  check(chosen.find((r) => r.key === 'c').dest === 'Overheads' && chosen.find((r) => r.key === 'a').dest === 'new', 'match: the user’s choices stand');
  check(planMatch(rows, tracks, { a: 'Overheads' }).problems.length === 1, 'match: a mono recording onto a stereo track is refused');
  check(likeness('OH L', 'OH R') === 0, 'match: sides never mix');
  // a stereo recording onto a session that split it into two mono tracks; a stereo track of that name still wins
  const split = planMatch([{ key: 'f', track: 'AMBI', width: 2 }], [{ name: 'AMBI L', width: 1 }, { name: 'AMBI R', width: 1 }]).rows[0];
  check(split.split?.join() === 'AMBI L,AMBI R' && split.dest === 'AMBI L + AMBI R' && split.how === 'same name', `match: stereo AMBI onto mono AMBI L + AMBI R (${split.dest})`);
  const st = planMatch([{ key: 'f', track: 'AMBI', width: 2 }], [{ name: 'AMBI L', width: 1 }, { name: 'AMBI R', width: 1 }, { name: 'AMBI', width: 2 }]).rows[0];
  check(st.dest === 'AMBI' && !st.split, `match: a stereo AMBI track is used first (${st.dest})`);
  const lr = planMatch([{ key: 'f', track: 'OH', width: 2 }], [{ name: 'OH Left', width: 1 }, { name: 'OH Right', width: 1 }]).rows[0];
  check(lr.split?.join() === 'OH Left,OH Right', `match: "Left"/"Right" names too (${lr.dest})`);
  const used = planMatch([{ key: 'f', track: 'AMBI', width: 2 }, { key: 'g', track: 'AMBI L', width: 1 }], [{ name: 'AMBI L', width: 1 }, { name: 'AMBI R', width: 1 }]).rows;
  check(used[1].dest === 'AMBI L' && used[0].dest === 'new', `match: a side track already taken by a mono recording isn't shared (${used.map((r) => r.dest)})`);
  const pick = planMatch([{ key: 'f', track: 'Amb', width: 2 }], [{ name: 'Room 1', width: 1 }, { name: 'Room 2', width: 1 }], { f: 'split:Room 1|Room 2' }).rows[0];
  check(pick.split?.join() === 'Room 1,Room 2' && pick.how === 'chosen', `match: the user can pick any two mono tracks (${pick.dest})`);
  check(planMatch([{ key: 'f', track: 'Amb', width: 2 }], [{ name: 'Room 1', width: 1 }, { name: 'Room', width: 2 }], { f: 'split:Room 1|Room' }).problems.length === 1, 'match: a split onto a stereo track is refused');
}

// ---- the fixture and the service
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-svc-'));
const facts = JSON.parse(execFileSync('python3', ['-I', path.join(ROOT, 'test', 'make_fixture.py'), tmp]).toString());
const session = path.join(tmp, 'Session'), card = path.join(tmp, 'Card'), home = path.join(tmp, 'Application Support');
fs.mkdirSync(home); fs.mkdirSync(path.join(tmp, 'Trash'));

const schemaSrc = [process.env.PTSL_SCHEMA_DIR, path.join(os.homedir(), 'Library/Application Support/Reconcile/schema'), path.join(os.homedir(), 'array-crew/studio/schema')]
  .find((d) => d && fs.existsSync(d) && fs.readdirSync(d).some((f) => f.endsWith('.desc')));
let pt = null, fakeApp = null;
const ptState = { sessionPath: path.join(session, 'Session.ptx'), clips: [], spots: [], markers: [], deleted: [], imports: [],
  files: [], timeline: {}, sel: { in_time: '0', out_time: '0' }, clipSel: [], strayClipSel: [], presses: [] };
if (schemaSrc) {
  const schema = loadSchema(schemaSrc);
  fs.cpSync(schemaSrc, path.join(home, 'schema'), { recursive: true });
  fakeApp = path.join(tmp, 'Pro Tools.app');                       // the version the service reads with `defaults`
  fs.mkdirSync(path.join(fakeApp, 'Contents'), { recursive: true });
  execFileSync('defaults', ['write', path.join(fakeApp, 'Contents', 'Info'), 'CFBundleShortVersionString', schema.version]);
  const T = [];
  const add = (name, format) => { const t = { id: `id-${T.length + 1}`, name, index: T.length + 1, type: 'TT_Audio', format, track_attributes: {} }; T.push(t); return t; };
  add('Kick', 'TF_Mono'); add('Snare', 'TF_Mono'); add('OH L', 'TF_Mono'); add('OH R', 'TF_Mono'); add('Room', 'TF_Stereo'); add('Lead Vox', 'TF_Mono'); add('Bass', 'TF_Mono');
  const handlers = {
    GetSessionPath: () => ({ session_path: { path: ptState.sessionPath } }),
    CreateNewTracks: (b) => { const t = add(b.track_name, b.track_format); return { number_of_tracks: 1, created_track_names: [t.name], created_track_ids: [t.id] }; },
    Import: (b) => {
      ptState.imports.push(b.audio_data.destination);
      for (const f of b.audio_data.file_list) {
        if (!path.isAbsolute(f) || !fs.existsSync(f)) throw { type: 'PT_InvalidParameter', message: `no file ${f}` };
        const base = path.basename(f, '.wav');
        ptState.clips.push({ clip_id: `clip-${ptState.clips.length + 1}`, clip_full_name: base, clip_root_name: base, file: f });
      }
      return {};
    },
    GetClipList: (b) => { const o = b.pagination_request?.offset ?? 0, n = b.pagination_request?.limit ?? 50; return { clip_list: ptState.clips.slice(o, o + n), pagination_response: { total: ptState.clips.length } }; },
    SpotClipsByID: (b) => { const t = T.find((x) => x.id === b.dst_track_id); if (!t) throw { type: 'PT_InvalidParameter', message: 'no track' };
      const w = /Stereo/.test(t.format) ? 2 : 1; if (b.src_clips.length !== w) throw { type: 'PT_InvalidParameter', message: 'clip count' };
      ptState.spots.push({ track: t.name, clips: b.src_clips.map((id) => ptState.clips.find((c) => c.clip_id === id)), at: Number(b.dst_location_data.location.location) }); return {}; },
    GetMemoryLocations: () => ({ memory_locations: [{ number: 1 }, { number: 32000 }], pagination_response: { total: 2 } }),
    CreateMemoryLocation: (b) => { ptState.markers.push(b); return {}; },
    DeleteTracks: (b) => { ptState.deleted.push(...b.track_names); return { success_count: b.track_names.length }; },
    // the session's own recordings on the timeline (one main playlist per track), the timeline and clip-list selection
    GetFileLocation: (b) => {
      const sel = (b.file_filters ?? []).includes('FLTFilter_SelectedClipsClipsList');
      const ids = sel ? new Set(ptState.clipSel.map((id) => ptState.clips.find((c) => c.clip_id === id)?.file_id)) : null;
      return { file_locations: ptState.files.filter((f) => !ids || ids.has(f.file_id)) };
    },
    // like the real Pro Tools: playlist contents are private API
    GetTrackPlaylists: () => { throw { type: 'PT_CannotBeDone', message: 'Private API has not been enabled in this session.' }; },
    GetPlaylistElements: () => { throw { type: 'PT_CannotBeDone', message: 'Private API has not been enabled in this session.' }; },
    SetTimelineSelection: (b) => {
      ptState.sel = { in_time: b.in_time, out_time: b.out_time };
      for (const t of T) t.track_attributes.has_edit_selection = t.track_attributes.is_selected;
      const s0 = Number(b.in_time), e0 = Number(b.out_time);
      ptState.clipSel = [...ptState.strayClipSel, ...T.filter((t) => t.track_attributes.is_selected === 'TAState_SetExplicitly')
        .flatMap((t) => (ptState.timeline[t.id] ?? []).filter((e) => e.s < e0 && e.e > s0).flatMap((e) => e.clips))];
      return {};
    },
    GetTimelineSelection: () => ptState.sel,
    Undo: () => ({}),
  };
  // Kick (audio) and Spare (the silent take) as recorded: whole-file clips on the timeline at take 1
  const T1 = facts.T1, len = 12 * 48000;
  for (const [name, track] of [['KICK_01', 'Kick'], ['SPARE_01', add('Spare', 'TF_Mono').name]]) {
    const file_id = `file-${name}`, clip_id = `rec-${name}`, t = T.find((x) => x.name === track);
    ptState.files.push({ file_id, path: path.join(session, 'Audio Files', `${name}.wav`), info: { is_online: true } });
    ptState.clips.push({ clip_id, file_id, clip_full_name: name, clip_root_name: name });
    ptState.timeline[t.id] = [{ s: T1, e: T1 + len, clips: [clip_id] }];
  }
  ptState.contains = () => { for (const t of T) t.track_attributes.contains_clips = (ptState.timeline[t.id] ?? []).length > 0; };
  ptState.contains();
  pt = await startFakeProTools(schema, { tracks: [], handlers });
  pt.state.tracks = T;                                             // the stand-in's GetTrackList reads this list
} else console.log('skip import checks: no PTSL schema found (extract one with lib/blocks/ptsl-client/extract-schema.mjs)');

// Pro Tools' Clear dialog, pressed: the clips selected in the clip list leave the session
const hook = http.createServer((req, res) => {
  const button = decodeURIComponent(req.url.slice(1));
  ptState.presses.push({ button, clipSel: [...ptState.clipSel] });
  if (button === 'Remove') {
    ptState.clips = ptState.clips.filter((c) => !ptState.clipSel.includes(c.clip_id));
    for (const k of Object.keys(ptState.timeline)) ptState.timeline[k] = ptState.timeline[k].filter((e) => !e.clips.some((c) => ptState.clipSel.includes(c)));
    ptState.clipSel = [];
    ptState.contains();
  }
  res.end('clicked');
}).listen(0, '127.0.0.1');
await new Promise((r) => hook.once('listening', r));
const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const copyTo = path.join(tmp, 'Fast SSD', 'Reconciler Copies');
fs.mkdirSync(path.dirname(copyTo), { recursive: true });
const env = { ...process.env, APP_PORT: String(port), APP_SECRET: 'test-token', APP_HOME: home, RECONCILE_TRASH: path.join(tmp, 'Trash'),
  RECONCILE_PRO_TOOLS_RUNNING: '0', RECONCILE_FAKE_READ_MBPS: '20',               // the "card" reads slowly
  RECONCILE_FAKE_TARGETS: JSON.stringify([{ name: 'Fast SSD', mount: path.dirname(copyTo), dir: copyTo, free: 5e11, mbps: 900, measured: true }]),
  RECONCILE_CLEAR_CMD: JSON.stringify([process.execPath, '-e', 'fetch(process.argv[1] + "/" + encodeURIComponent(process.argv[2])).then((r) => r.text()).then((t) => process.stdout.write(t))', `http://127.0.0.1:${hook.address().port}`]),
  ...(pt ? { PTSL_ADDRESS: pt.address, PRO_TOOLS_APP: fakeApp } : {}) };
let svc, svcLog = '';
async function startSvc() {
  svc = spawn(process.execPath, [path.join(ROOT, 'service', 'main.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  svc.stdout.on('data', (d) => { svcLog += d; }); svc.stderr.on('data', (d) => { svcLog += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
}
const stopSvc = (sig) => new Promise((r) => { svc.once('exit', r); svc.kill(sig); });
const base = `http://127.0.0.1:${port}`;
await startSvc();
const call = async (name, body = {}, token = 'test-token') => {
  const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': token }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
// the state, read from the stream the page uses
async function state() {
  const r = await fetch(`${base}/api/events?token=test-token`);
  const reader = r.body.getReader(); let buf = '';
  for (;;) { const { value } = await reader.read(); buf += new TextDecoder().decode(value); const m = /data: (.*)\n\n/.exec(buf); if (m) { reader.cancel(); return JSON.parse(m[1]); } }
}
async function until(fn, what, ms = 120000) {
  for (const end = Date.now() + ms; Date.now() < end; ) { const s = await state(); if (fn(s)) return s; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error(`timed out waiting for ${what}\n${svcLog}`);
}

try {
  const h = await (await fetch(`${base}/health`)).json();
  check(h.up && h.app === 'reconcile', '/health answers without a token');
  check((await call('start', {}, 'wrong')).status === 401, 'a wrong token is refused');
  check((await call('start', { master: session, backup: session })).status === 200, 'start (same folder) is accepted, then fails plainly');
  let s = await until((x) => x.scan?.stage === 'error', 'the same-folder error');
  check(/same folder/.test(s.scan.error), `same folder as backup is refused (${s.scan.error})`);

  check((await call('start', { master: session, backup: card })).status === 200, 'start');
  // a slow drive: asked first, with the fastest drive offered; the copy runs, then verification from the copy
  s = await until((x) => ['askCopy', 'done', 'error'].includes(x.scan?.stage), 'the slow-drive question');
  check(s.scan.stage === 'askCopy' && s.scan.copyOffer?.to.name === 'Fast SSD' && s.scan.copyOffer.mbps === 20, `slow drive: copy to the fastest drive offered (${s.scan.stage}, ${JSON.stringify(s.scan.copyOffer)})`);
  check((await call('copy', { choice: 'copy' })).status === 200, 'copy chosen');
  s = await until((x) => x.scan?.stage === 'done' || x.scan?.stage === 'error', 'verification');
  check(s.scan.stage === 'done', `verification complete (${s.scan.error || ''})`);
  const L = Object.fromEntries(s.scan.lines.map((l) => [l.name, l]));
  check(s.scan.takes === 2 && s.scan.lines.length === 13, `2 takes, 13 recordings (${s.scan.takes}, ${s.scan.lines.length})`);
  check(L.KICK_01.verify.state === 'errors' && /^Dropout: 32 samples of digital silence inside the audio at 0:03\.000/.test(L.KICK_01.master.items.join()), `KICK_01: the 32-sample hole, red (${L.KICK_01.master.items})`);
  check(/Patched over for 6 samples at 0:07\.000/.test(L.KICK_01.master.items.join()) && !/Differs from the backup/.test(L.KICK_01.master.items.join()), `KICK_01: the concealed packet, red, not "differs" (${L.KICK_01.master.items})`);
  check(L.ROOM_01.verify.state === 'errors' && /Dropout: 32 samples .* at 0:05\.000/.test(L.ROOM_01.master.items.join()), `ROOM_01 (quiet, -85 dBFS): its hole found and red, not "silent" (${L.ROOM_01.verify.state}: ${L.ROOM_01.master.items})`);
  check(L.BV_02.verify.state === 'errors' && /Dropout: 60 samples .* at 0:03\.000/.test(L.BV_02.master.items.join()), `BV_02: a hole the backup shares is still red (${L.BV_02.verify.state}: ${L.BV_02.master.items})`);
  check(L['OH_01 L'].verify.state === 'errors' && L['OH_01 R'].verify.state === 'clean', 'OH_01 L red, OH_01 R clean');
  check(L.SNARE_02.verify.state === 'backupErrors' && /Backup silent for 42 ms at 0:02\.000/.test(L.SNARE_02.backup.items.join()), `SNARE_02: backup dropout, orange (${L.SNARE_02.backup.items})`);
  check(L.VOX_02.verify.state === 'differs' && /Missing 200 ms/.test(L.VOX_02.master.items.join()), `VOX_02: master dropped 0.2 s: reported grey, not repaired (${L.VOX_02.master.items})`);
  check(L.SPARE_01.verify.state === 'silent', 'SPARE_01: silent');
  for (const n of ['KICK_02', 'SNARE_01', 'VOX_01', 'OH_02 L', 'OH_02 R']) check(L[n].verify.state === 'clean', `${n}: clean`);
  check(L.KICK_02.pair.backup === 'card.wav' && L.VOX_01.pair.backup === 'vox.wav', 'paired by content across two backup files');
  check(s.scan.summary.errors === 4 && s.scan.summary.differs === 1 && s.scan.summary.backupErrors === 1, `summary (${JSON.stringify(s.scan.summary)})`);

  // the backup was copied byte for byte to the chosen drive, and the checks read the copy
  const copies = fs.readdirSync(copyTo).filter((f) => f.endsWith('.wav'));
  const same = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));
  const cardFiles = fs.readdirSync(card).filter((f) => f.endsWith('.wav')).map((f) => path.join(card, f));
  check(copies.length === cardFiles.length && cardFiles.every((f) => copies.some((c) => same(f, path.join(copyTo, c)))), `backup copied byte-exact to the fast drive (${copies.length} of ${cardFiles.length})`);
  check(s.scan.copiedTo === copyTo, 'the scan read the copy');
  check(fs.existsSync(path.join(home, 'savepoint.json')), 'save point written after verification');

  // silent recordings: listed by name and take; deleting moves them to the Trash, never while the session is open
  check(JSON.stringify(s.scan.silent) === JSON.stringify([{ name: 'SPARE_01', take: 1 }]), `silent recordings listed (${JSON.stringify(s.scan.silent)})`);
  let sr;
  if (pt) {
    // Pro Tools open with this session: a stray clip-list selection (another file) stops it before anything is pressed
    ptState.strayClipSel = ['rec-KICK_01'];
    sr = await call('silent', { action: 'delete', names: ['SPARE_01'] });
    check(sr.status === 200 && !sr.moved.length && /KICK_01\.wav/.test(sr.failed[0]?.reason) && !ptState.presses.length,
      `refused when the clip list has another file selected; nothing pressed or moved (${JSON.stringify(sr)})`);
    ptState.strayClipSel = [];
    // then: the take selected on its track only, Clear › Remove, the clip gone, the file to the Trash, the empty track deleted
    sr = await call('silent', { action: 'delete', names: ['SPARE_01', 'KICK_01'] });
    check(ptState.presses.length === 1 && ptState.presses[0].button === 'Remove' && ptState.presses[0].clipSel.join() === 'rec-SPARE_01',
      `Clear › Remove pressed once with only SPARE_01 selected (${JSON.stringify(ptState.presses)})`);
    check(Number(ptState.sel.in_time) === facts.T1 && Number(ptState.sel.out_time) === facts.T1 + 12 * 48000, `selection is exactly the take (${JSON.stringify(ptState.sel)})`);
    check(!ptState.clips.some((c) => c.clip_id === 'rec-SPARE_01') && ptState.clips.some((c) => c.clip_id === 'rec-KICK_01'), 'SPARE_01 cleared from the clip list, KICK_01 untouched');
    check(sr.tracksDeleted?.join() === 'Spare' && ptState.deleted.includes('Spare') && !ptState.deleted.includes('Kick'), `the empty Spare track deleted, nothing else (${JSON.stringify(sr.tracksDeleted)})`);
    // the session's own recordings leave the stand-in's clip list so the import below starts as before
    ptState.clips = ptState.clips.filter((c) => !c.clip_id.startsWith('rec-')); ptState.deleted = [];
  } else sr = await call('silent', { action: 'delete', names: ['SPARE_01', 'KICK_01'] });
  check(sr.status === 200 && sr.moved.join() === 'SPARE_01', `only the silent one is moved, never a recording with audio (${JSON.stringify(sr)})`);
  check(!fs.existsSync(path.join(session, 'Audio Files', 'SPARE_01.wav')) && fs.existsSync(path.join(tmp, 'Trash', 'SPARE_01.wav')), 'SPARE_01 is in the Trash');
  s = await state();
  check(s.scan.silent.length === 0 && s.scan.lines.find((l) => l.name === 'SPARE_01').verify.state === 'deleted', 'its line says it was moved to the Trash');

  // reconcile everything, the backup too
  check((await call('reconcile-all', { includeBackup: true })).queued === 5, 'Reconcile All queues 4 masters and 1 backup');
  s = await until((x) => x.scan.reconcile.finished && !x.scan.reconcile.working, 'reconcile');
  const M = Object.fromEntries(s.scan.lines.map((l) => [l.name, l]));
  check(M.KICK_01.repair.state === 'done', `KICK_01 reconciled (${M.KICK_01.repair.reason})`);
  check(M['OH_01 L'].repair.state === 'done', 'OH_01 L reconciled');
  check(M.VOX_02.repair.state === 'none', `VOX_02: left alone (${M.VOX_02.repair.state})`);
  check(M.ROOM_01.repair.state === 'done' && !/estimated/.test(M.ROOM_01.repair.reason), `ROOM_01 filled from the backup (${M.ROOM_01.repair.reason})`);
  check(M.BV_02.repair.state === 'done' && /estimated .*same hole/.test(M.BV_02.repair.reason), `BV_02 estimated, and says why (${M.BV_02.repair.reason})`);
  {
    const pcm = (f) => { const b = fs.readFileSync(f), o = b.indexOf('data') + 8; return (i) => b.readIntLE(o + 3 * i, 3); };
    const room = pcm(path.join(card, 'room.wav')), clip = pcm(path.join(session, 'Reconciled Audio', 'ROOM_01_R1.wav')), m = pcm(path.join(session, 'Audio Files', 'ROOM_01.wav'));
    const cs = 0, at = 5 * R;                                        // the clip starts at the take's start (hole - 15 s < 0)
    let same = true, rest = true;
    for (let i = 0; i < 32; i++) if (clip(at - cs + i) !== room(facts.B1 + at + i)) same = false;
    for (const i of [0, at - 1, at + 32, at + 5 * R]) if (clip(i - cs) !== m(i)) rest = false;
    check(same && rest, 'ROOM_01_R1: the hole is the backup’s audio, sample for sample; the rest is the master');
    const kick = pcm(path.join(card, 'card.wav').replace(/$/, '')), kc = pcm(path.join(session, 'Reconciled Audio', 'KICK_01_R1.wav'));
    const ki = (i) => kick(i * 4);                                     // card.wav: KICK is channel 0 of 4
    let packet = true; for (let k = 0; k < 6; k++) if (kc(7 * R + k) !== ki(facts.B1 + 7 * R + k)) packet = false;
    check(packet, 'KICK_01_R1: the concealed packet is the backup’s audio, sample for sample');
    const e = pcm(path.join(session, 'Reconciled Audio', 'BV_02_E1.wav'));
    let nz = 0; for (let i = 0; i < 60; i++) if (e(3 * R + i) !== 0) nz++;
    check(nz === 60, `BV_02_E1: the hole is filled (${nz} of 60 samples)`);
  }
  check(M.SNARE_02.backupRepair.state === 'done', `SNARE_02: backup repaired (${M.SNARE_02.backupRepair.reason})`);
  const rec = fs.readdirSync(path.join(session, 'Reconciled Audio')).filter((f) => f.endsWith('.wav')).sort();
  check(JSON.stringify(rec) === JSON.stringify(['BV_02_E1.wav', 'KICK_01_R1.wav', 'OH_01 L_R1.wav', 'OH_01 R_R1.wav', 'ROOM_01_R1.wav']), `Reconciled Audio: BV (estimated: E), KICK, OH L and its partner OH R, ROOM (${rec})`);
  check(fs.readdirSync(path.join(session, 'Repaired Backup')).length === 1, 'Repaired Backup: one clip');
  // the masters are untouched
  const master = fs.readFileSync(path.join(session, 'Audio Files', 'KICK_01.wav'));
  check(master.readIntLE(master.indexOf('data') + 8 + 3 * R * 3, 3) === 0, 'the master file still has its hole (never written)');
  s = await until((x) => x.pending?.clips === 5, 'the import list');
  check(s.pending.clips === 5 && s.pending.tracks === 4, `5 clips (4 tracks) waiting for import (${JSON.stringify(s.pending)})`);
  const sp = JSON.parse(fs.readFileSync(path.join(home, 'savepoint.json'), 'utf8'));
  check(sp.why === 'reconciled' && sp.scan.lines.length === 13, `save point after reconciling (${sp.why})`);
  // a crash: the save point brings the scan back, and the clips are still waiting
  await stopSvc('SIGKILL'); await startSvc();
  s = await state();
  check(s.scan?.restored && s.scan.stage === 'done' && s.scan.lines.find((l) => l.name === 'KICK_01').repair.state === 'done', 'after a crash the scan is back from the save point');
  s = await until((x) => x.pending?.clips === 5, 'the import list after the crash');
  check(true, 'clips still waiting for import after the crash');

  if (pt) {
    // refused while recording, and nothing changed
    pt.state.transport = 'TS_TransportRecording';
    let r = await call('import', { mode: 'new' });
    check(r.state === 'refused' && /playing or recording/.test(r.error) && ptState.imports.length === 0, `import refused while Pro Tools records (${r.error})`);
    pt.state.transport = 'TS_TransportStopped';
    ptState.sessionPath = '/Users/someone/Other/Other.ptx';
    r = await call('import/plan');
    check(r.status === 409 && /isn’t the one checked/.test(r.error), `another session open: refused (${r.error})`);
    ptState.sessionPath = path.join(session, 'Session.ptx');

    // match preview
    const plan = await call('import/plan');
    const byTrack = Object.fromEntries(plan.rows.map((x) => [x.track, x]));
    check(byTrack.KICK.dest === 'Kick' && byTrack.KICK.how === 'same name', `preview: KICK → Kick (${byTrack.KICK.dest}, ${byTrack.KICK.how})`);
    check(byTrack.OH.width === 2 && byTrack.OH.dest === 'OH L + OH R' && byTrack.OH.how === 'same name', `preview: OH (stereo) → the session's mono OH L + OH R (${byTrack.OH.dest}, ${byTrack.OH.how})`);
    // match import, with the user sending KICK to a new track instead
    r = await call('import', { mode: 'match', chosen: { [byTrack.KICK.key]: 'new' } });
    check(r.state === 'done' && r.placed === 4 && r.created.join() === 'KICK Reconciled,ROOM Reconciled,BV Reconciled', `matched import: 4 places; KICK new by choice, ROOM and BV new (no such tracks) (${JSON.stringify(r)})`);
    const oh = ptState.spots.find((x) => x.track === 'OH L'), ohR = ptState.spots.find((x) => x.track === 'OH R');
    check(oh && ohR && oh.clips.map((c) => path.basename(c.file)).join() === 'OH_01 L_R1.wav' && ohR.clips.map((c) => path.basename(c.file)).join() === 'OH_01 R_R1.wav' && ohR.at === oh.at,
      `OH: the left side onto OH L, the right onto OH R, at the same place (${oh?.clips.map((c) => path.basename(c.file))} / ${ohR?.clips.map((c) => path.basename(c.file))})`);
    const kick = ptState.spots.find((x) => x.track === 'KICK Reconciled');
    const kickStart = 3 * R - 15 * R < 0 ? 0 : 3 * R - 15 * R;
    check(kick && kick.at === facts.T1 + kickStart, `KICK on its new track at the take's session position + clip start (${kick?.at})`);
    check(oh && oh.at === facts.T1 + 0, `OH clip spotted at sample ${oh?.at}`);
    check(ptState.imports.join() === 'MD_ClipList' && ptState.deleted.length === 0, 'imported to the clip list: no scratch tracks made or deleted');
    check(ptState.markers.length === 5 && ptState.markers.every((m) => m.number >= 2 && m.number < 32000 && m.location === 'MLC_Track'), `a marker on each track, numbered above the user's (${ptState.markers.map((m) => m.number)})`);
    s = await until((x) => x.pending?.clips === 0, 'the import list emptied');
    check(s.pending.clips === 0, 'nothing left to import');
    const man = JSON.parse(fs.readFileSync(path.join(session, 'Reconciled Audio', '.reconcile.json'), 'utf8'));
    check(Object.values(man.files).every((f) => f.imported), 'the session’s record marks every clip imported');
    check((await call('protools')).state === 'this', 'Pro Tools reports this session open');

    // new tracks: reconcile another and import onto new tracks
    check((await call('import', { mode: 'new' })).status === 409, 'importing again with nothing new is refused');

    // a second run: what is already repaired isn't repaired again; a clip the user deleted is written again
    const RA = path.join(session, 'Reconciled Audio');
    await call('start', { master: session, backup: card });
    s = await until((x) => x.scan?.stage === 'done', 'second verification');
    let S2 = Object.fromEntries(s.scan.lines.map((l) => [l.name, l]));
    check(['KICK_01', 'OH_01 L', 'ROOM_01', 'BV_02'].every((k) => S2[k].verify.state === 'repaired' && !S2[k].canReconcile) && /repaired: KICK_01_R1\.wav/.test(S2.KICK_01.master.items.join()),
      `second run: every repaired dropout shows as repaired, nothing offered twice (${['KICK_01', 'OH_01 L', 'ROOM_01', 'BV_02'].map((k) => S2[k].verify.state)}; ${S2.KICK_01.master.items})`);
    check((await call('reconcile-all', { includeBackup: false })).queued === 0, 'second run: nothing to reconcile');
    for (const f of ['KICK_01_R1.wav', 'OH_01 L_R1.wav', 'OH_01 R_R1.wav']) fs.rmSync(path.join(RA, f));
    await call('start', { master: session, backup: card });
    s = await until((x) => x.scan?.stage === 'done', 'third verification');
    S2 = Object.fromEntries(s.scan.lines.map((l) => [l.name, l]));
    check(S2.KICK_01.verify.state === 'errors' && S2.ROOM_01.verify.state === 'repaired', `after the user deleted KICK's and OH's clips they are red again; ROOM stays repaired (${S2.KICK_01.verify.state}, ${S2.ROOM_01.verify.state})`);
    await call('reconcile-all', { includeBackup: false });
    await until((x) => x.scan.reconcile.finished && !x.scan.reconcile.working, 'second reconcile');
    check(fs.existsSync(path.join(RA, 'KICK_01_R1.wav')) && !fs.existsSync(path.join(RA, 'ROOM_01_R2.wav')), 'KICK_01_R1 written again; ROOM not repaired twice');
    const n = ptState.spots.length;
    s = await until((x) => x.pending?.clips === 3, 'the second run’s clips waiting');
    r = await call('import', { mode: 'new' });
    check(r.state === 'done' && r.created.join() === 'KICK Reconciled 2,OH Reconciled', `new tracks: KICK Reconciled 2 and OH Reconciled (${r.created})`);
    check(ptState.spots.slice(n).every((x) => x.track.endsWith('Reconciled') || x.track.endsWith('Reconciled 2')), 'every clip on a new track');
  }
  // a normal quit removes the save point
  await stopSvc('SIGTERM');
  check(!fs.existsSync(path.join(home, 'savepoint.json')), 'quitting removes the save point');
} catch (e) {
  console.log(`FAIL ${e.stack || e}`); fails++;
} finally {
  try { svc.kill('SIGTERM'); } catch {}
  await pt?.close();
  if (fails) console.log(svcLog.split('\n').slice(-30).join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `${fails} service check(s) FAILED` : 'all service checks passed');
process.exit(fails ? 1 : 0);
