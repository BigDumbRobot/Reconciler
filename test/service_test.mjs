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
}

// ---- the fixture and the service
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-svc-'));
const facts = JSON.parse(execFileSync('python3', ['-I', path.join(ROOT, 'test', 'make_fixture.py'), tmp]).toString());
const session = path.join(tmp, 'Session'), card = path.join(tmp, 'Card'), home = path.join(tmp, 'Application Support');
fs.mkdirSync(home); fs.mkdirSync(path.join(tmp, 'Trash'));

const schemaSrc = [process.env.PTSL_SCHEMA_DIR, path.join(os.homedir(), 'Library/Application Support/Reconcile/schema'), path.join(os.homedir(), 'array-crew/studio/schema')]
  .find((d) => d && fs.existsSync(d) && fs.readdirSync(d).some((f) => f.endsWith('.desc')));
let pt = null, fakeApp = null;
const ptState = { sessionPath: path.join(session, 'Session.ptx'), clips: [], spots: [], markers: [], deleted: [], imports: [] };
if (schemaSrc) {
  const schema = loadSchema(schemaSrc);
  fs.cpSync(schemaSrc, path.join(home, 'schema'), { recursive: true });
  fakeApp = path.join(tmp, 'Pro Tools.app');                       // the version the service reads with `defaults`
  fs.mkdirSync(path.join(fakeApp, 'Contents'), { recursive: true });
  execFileSync('defaults', ['write', path.join(fakeApp, 'Contents', 'Info'), 'CFBundleShortVersionString', schema.version]);
  const T = [];
  const add = (name, format) => { const t = { id: `id-${T.length + 1}`, name, index: T.length + 1, type: 'TT_Audio', format, track_attributes: {} }; T.push(t); return t; };
  add('Kick', 'TF_Mono'); add('Snare', 'TF_Mono'); add('OH', 'TF_Stereo'); add('Room', 'TF_Stereo'); add('Lead Vox', 'TF_Mono'); add('Bass', 'TF_Mono');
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
  };
  pt = await startFakeProTools(schema, { tracks: [], handlers });
  pt.state.tracks = T;                                             // the stand-in's GetTrackList reads this list
} else console.log('skip import checks: no PTSL schema found (extract one with lib/blocks/ptsl-client/extract-schema.mjs)');

const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const copyTo = path.join(tmp, 'Fast SSD', 'Reconcile Copies');
fs.mkdirSync(path.dirname(copyTo), { recursive: true });
const env = { ...process.env, APP_PORT: String(port), APP_SECRET: 'test-token', APP_HOME: home, RECONCILE_TRASH: path.join(tmp, 'Trash'),
  RECONCILE_PRO_TOOLS_RUNNING: '0', RECONCILE_FAKE_READ_MBPS: '20',               // the "card" reads slowly
  RECONCILE_FAKE_TARGETS: JSON.stringify([{ name: 'Fast SSD', mount: path.dirname(copyTo), dir: copyTo, free: 5e11, mbps: 900, measured: true }]),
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
  check(s.scan.takes === 2 && s.scan.lines.length === 11, `2 takes, 11 recordings (${s.scan.takes}, ${s.scan.lines.length})`);
  check(L.KICK_01.verify.state === 'errors' && /Silent for 32 samples at 0:03\.000/.test(L.KICK_01.master.items.join()), `KICK_01: the 32-sample hole, red (${L.KICK_01.master.items})`);
  check(L['OH_01 L'].verify.state === 'errors' && L['OH_01 R'].verify.state === 'clean', 'OH_01 L red, OH_01 R clean');
  check(L.SNARE_02.verify.state === 'backupErrors' && /Backup silent for 42 ms at 0:02\.000/.test(L.SNARE_02.backup.items.join()), `SNARE_02: backup dropout, orange (${L.SNARE_02.backup.items})`);
  check(L.VOX_02.verify.state === 'differs' && /Missing 200 ms/.test(L.VOX_02.master.items.join()), `VOX_02: master dropped 0.2 s: reported grey, not repaired (${L.VOX_02.master.items})`);
  check(L.SPARE_01.verify.state === 'silent', 'SPARE_01: silent');
  for (const n of ['KICK_02', 'SNARE_01', 'VOX_01', 'OH_02 L', 'OH_02 R']) check(L[n].verify.state === 'clean', `${n}: clean`);
  check(L.KICK_02.pair.backup === 'card.wav' && L.VOX_01.pair.backup === 'vox.wav', 'paired by content across two backup files');
  check(s.scan.summary.errors === 2 && s.scan.summary.differs === 1 && s.scan.summary.backupErrors === 1, `summary (${JSON.stringify(s.scan.summary)})`);

  // the backup was copied byte for byte to the chosen drive, and the checks read the copy
  const copies = fs.readdirSync(copyTo).filter((f) => f.endsWith('.wav'));
  const same = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));
  const cardFiles = fs.readdirSync(card).filter((f) => f.endsWith('.wav')).map((f) => path.join(card, f));
  check(copies.length === cardFiles.length && cardFiles.every((f) => copies.some((c) => same(f, path.join(copyTo, c)))), `backup copied byte-exact to the fast drive (${copies.length} of ${cardFiles.length})`);
  check(s.scan.copiedTo === copyTo, 'the scan read the copy');
  check(fs.existsSync(path.join(home, 'savepoint.json')), 'save point written after verification');

  // silent recordings: listed by name and take; deleting moves them to the Trash, never while the session is open
  check(JSON.stringify(s.scan.silent) === JSON.stringify([{ name: 'SPARE_01', take: 1 }]), `silent recordings listed (${JSON.stringify(s.scan.silent)})`);
  if (pt) {
    let r = await call('silent', { action: 'delete', names: ['SPARE_01'] });
    check(r.status === 409 && /session open/.test(r.error), `delete refused while Pro Tools has the session open (${r.error})`);
    ptState.sessionPath = '/Users/someone/Other/Other.ptx';
  }
  let sr = await call('silent', { action: 'delete', names: ['SPARE_01', 'KICK_01'] });
  if (pt) ptState.sessionPath = path.join(session, 'Session.ptx');
  check(sr.status === 200 && sr.moved.join() === 'SPARE_01', `only the silent one is moved, never a recording with audio (${JSON.stringify(sr)})`);
  check(!fs.existsSync(path.join(session, 'Audio Files', 'SPARE_01.wav')) && fs.existsSync(path.join(tmp, 'Trash', 'SPARE_01.wav')), 'SPARE_01 is in the Trash');
  s = await state();
  check(s.scan.silent.length === 0 && s.scan.lines.find((l) => l.name === 'SPARE_01').verify.state === 'deleted', 'its line says it was moved to the Trash');

  // reconcile everything, the backup too
  check((await call('reconcile-all', { includeBackup: true })).queued === 3, 'Reconcile All queues 2 masters and 1 backup');
  s = await until((x) => x.scan.reconcile.finished && !x.scan.reconcile.working, 'reconcile');
  const M = Object.fromEntries(s.scan.lines.map((l) => [l.name, l]));
  check(M.KICK_01.repair.state === 'done', `KICK_01 reconciled (${M.KICK_01.repair.reason})`);
  check(M['OH_01 L'].repair.state === 'done', 'OH_01 L reconciled');
  check(M.VOX_02.repair.state === 'none', `VOX_02: left alone (${M.VOX_02.repair.state})`);
  check(M.SNARE_02.backupRepair.state === 'done', `SNARE_02: backup repaired (${M.SNARE_02.backupRepair.reason})`);
  const rec = fs.readdirSync(path.join(session, 'Reconciled Audio')).filter((f) => f.endsWith('.wav')).sort();
  check(JSON.stringify(rec) === JSON.stringify(['KICK_01_R1.wav', 'OH_01 L_R1.wav', 'OH_01 R_R1.wav']), `Reconciled Audio: KICK, OH L and its partner OH R (${rec})`);
  check(fs.readdirSync(path.join(session, 'Repaired Backup')).length === 1, 'Repaired Backup: one clip');
  // the masters are untouched
  const master = fs.readFileSync(path.join(session, 'Audio Files', 'KICK_01.wav'));
  check(master.readIntLE(master.indexOf('data') + 8 + 3 * R * 3, 3) === 0, 'the master file still has its hole (never written)');
  s = await until((x) => x.pending?.clips === 3, 'the import list');
  check(s.pending.clips === 3 && s.pending.tracks === 2, `3 clips (2 tracks) waiting for import (${JSON.stringify(s.pending)})`);
  const sp = JSON.parse(fs.readFileSync(path.join(home, 'savepoint.json'), 'utf8'));
  check(sp.why === 'reconciled' && sp.scan.lines.length === 11, `save point after reconciling (${sp.why})`);
  // a crash: the save point brings the scan back, and the clips are still waiting
  await stopSvc('SIGKILL'); await startSvc();
  s = await state();
  check(s.scan?.restored && s.scan.stage === 'done' && s.scan.lines.find((l) => l.name === 'KICK_01').repair.state === 'done', 'after a crash the scan is back from the save point');
  s = await until((x) => x.pending?.clips === 3, 'the import list after the crash');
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
    check(byTrack.OH.width === 2 && byTrack.OH.dest === 'OH' && byTrack.OH.how === 'same name', `preview: OH (stereo) → OH (${byTrack.OH.dest}, ${byTrack.OH.how})`);
    // match import, with the user sending KICK to a new track instead
    r = await call('import', { mode: 'match', chosen: { [byTrack.KICK.key]: 'new' } });
    check(r.state === 'done' && r.placed === 2 && r.created.join() === 'KICK Reconciled', `matched import: 2 places, one new track (${JSON.stringify(r)})`);
    const oh = ptState.spots.find((x) => x.track === 'OH');
    check(oh && oh.clips.map((c) => path.basename(c.file)).join() === 'OH_01 L_R1.wav,OH_01 R_R1.wav', 'OH (stereo) gets L then R together');
    const kick = ptState.spots.find((x) => x.track === 'KICK Reconciled');
    const kickStart = 3 * R - 15 * R < 0 ? 0 : 3 * R - 15 * R;
    check(kick && kick.at === facts.T1 + kickStart, `KICK on its new track at the take's session position + clip start (${kick?.at})`);
    check(oh && oh.at === facts.T1 + 0, `OH clip spotted at sample ${oh?.at}`);
    check(ptState.imports.join() === 'MD_ClipList' && ptState.deleted.length === 0, 'imported to the clip list: no scratch tracks made or deleted');
    check(ptState.markers.length === 2 && ptState.markers.every((m) => m.number >= 2 && m.number < 32000 && m.location === 'MLC_Track'), `a marker on each track, numbered above the user's (${ptState.markers.map((m) => m.number)})`);
    s = await until((x) => x.pending?.clips === 0, 'the import list emptied');
    check(s.pending.clips === 0, 'nothing left to import');
    const man = JSON.parse(fs.readFileSync(path.join(session, 'Reconciled Audio', '.reconcile.json'), 'utf8'));
    check(Object.values(man.files).every((f) => f.imported), 'the session’s record marks every clip imported');
    check((await call('protools')).state === 'this', 'Pro Tools reports this session open');

    // new tracks: reconcile another and import onto new tracks
    check((await call('import', { mode: 'new' })).status === 409, 'importing again with nothing new is refused');

    // a second run, imported on new tracks: earlier clips and track names are never overwritten
    await call('start', { master: session, backup: card });
    await until((x) => x.scan?.stage === 'done', 'second verification');
    await call('reconcile-all', { includeBackup: false });
    await until((x) => x.scan.reconcile.finished && !x.scan.reconcile.working, 'second reconcile');
    check(fs.existsSync(path.join(session, 'Reconciled Audio', 'KICK_01_R2.wav')), 'second run writes KICK_01_R2 next to R1');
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
