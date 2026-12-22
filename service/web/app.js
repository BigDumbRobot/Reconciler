// Reconcile's page: folders, one line per master file (bar 1: verification; bar 2: reconcile), and the questions.
// The state comes from the service's stream (/api/events); every action is a POST with the token.
'use strict';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TOKEN = new URLSearchParams(location.hash.slice(1)).get('token') || new URLSearchParams(location.search).get('token') || '';
const shell = window.reconcileShell || null;
if (shell) document.documentElement.classList.add('desktop-shell');

let S = null;                                     // the last state
const seen = { summary: null, confirm: null, importAsk: null, silent: null, copy: null, restored: null };
let dialogOpen = null;

async function api(name, body = {}) {
  const r = await fetch(`/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-token': TOKEN }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.error || `Failed (${r.status})`);
  return out;
}
function toast(text, ms = 4000) { const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms); }
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, 6000); } };

// ---- the stream
function connect() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  es.addEventListener('state', (e) => { S = JSON.parse(e.data); render(); });
  es.onerror = () => { $('status').innerHTML = '<b class="problem">Reconnecting…</b>'; };
}

// ---- folders
let filled = false;
function fillFolders() {
  if (filled || !S) return;
  filled = true;
  $('master').value = S.scan?.master || S.settings.master || '';
  $('backup').value = S.scan?.backup || S.settings.backup || '';
}
$('pickMaster').onclick = guard(async () => { const p = await shell.pickFolder('master', $('master').value); if (p) $('master').value = p; });
$('pickBackup').onclick = guard(async () => { const p = await shell.pickFolder('backup', $('backup').value); if (p) $('backup').value = p; });
$('start').onclick = guard(async () => {
  $('formError').hidden = true;
  try { await api('start', { master: $('master').value.trim(), backup: $('backup').value.trim() }); }
  catch (e) { $('formError').textContent = e.message; $('formError').hidden = false; }
});
$('cancel').onclick = guard(async () => { await api('cancel'); });
$('showReconciled').onclick = guard(() => api('reveal', { what: 'reconciled' }));
$('showRepaired').onclick = guard(() => api('reveal', { what: 'backup' }));
$('importNow').onclick = guard(() => importFlow());

// ---- lines
const CHECK = '<svg width="26" height="26" viewBox="0 0 26 26" aria-label="Verified"><circle cx="13" cy="13" r="11.5" fill="none" stroke="var(--green)" stroke-width="2.2"/><path d="M7.5 13.5l3.6 3.6 7.4-7.6" fill="none" stroke="var(--green)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS = (c) => `<svg width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="11.5" fill="${c}"/><path d="M13 7v7.5M13 18.4v.2" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/></svg>`;
const DASH = '<svg width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="11.5" fill="none" stroke="var(--muted)" stroke-width="2"/><path d="M8.5 13h9" stroke="var(--muted)" stroke-width="2.4" stroke-linecap="round"/></svg>';
const pct = (p) => `${Math.round((p ?? 0) * 100)}%`;
const bar = (p, cls = '') => `<div class="bar ${cls}"><i style="width:${pct(p)}"></i></div>`;
const list = (x, cls) => x.count ? `<ul class="${cls}">${x.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>${x.count > x.items.length ? `<span class="more ${cls}">and ${x.count - x.items.length} more</span>` : ''}` : '';

function lineHtml(l) {
  const v = l.verify, R = l.repair, B = l.backupRepair;
  let icon = '', what = '', btns = '', cls = '';
  const fixing = ['queued', 'running'].includes(R.state), fixingB = ['queued', 'running'].includes(B.state);
  switch (v.state) {
    case 'waiting': icon = DASH; what = '<span class="fine">Waiting</span>'; cls = 'quiet'; break;
    case 'running': icon = '<div class="spin"></div>'; what = `<span class="fine">Verifying ${pct(v.p)}</span>${bar(v.p)}`; break;
    case 'clean': icon = CHECK; what = '<span class="ok">Matches the backup sample for sample</span>'; break;
    case 'repaired': icon = CHECK; what = `<span class="ok">Repaired earlier: the clips are in Reconciled Audio</span>${list(l.master, 'fine')}`; break;
    case 'notfound': icon = DASH; what = '<span class="fine">Not found in the backup: nothing to compare it with</span>'; cls = 'quiet'; break;
    case 'silent': icon = DASH; what = '<span class="fine">Silent: nothing to compare</span>'; cls = 'quiet'; break;
    case 'approx': icon = DASH; what = '<span class="fine">Found in the backup, but not sample-identical (level or processing differs), so it can’t be verified</span>'; cls = 'quiet'; break;
    case 'deleted': icon = DASH; what = '<span class="fine">Silent: moved to the Trash</span>'; cls = 'quiet'; break;
    case 'failed': icon = CROSS('var(--red)'); what = `<span class="problem">${esc(v.reason || 'Couldn’t be checked')}</span>`; break;
    case 'errors': case 'differs': case 'backupErrors': {
      icon = v.state === 'errors' ? CROSS('var(--red)') : v.state === 'differs' ? CROSS('var(--muted)') : CROSS('var(--orange)');
      what = list(l.master, 'problem') + list(l.backup, 'warning');
      break;
    }
  }
  // bar 2 and the outcome
  if (R.state !== 'none') {
    if (fixing) what += `<span class="fine">${R.state === 'queued' ? 'Waiting to reconcile' : `Reconciling ${pct(R.p)}`}</span>${bar(R.p, 'fix')}`;
    else if (R.state === 'done') what += `<span class="done-text">✓ Reconciled: ${esc(R.reason)}</span>`;
    else if (R.state === 'unable' || R.state === 'failed') { cls = 'unable'; what += `<span class="unable-text">Unable to reconcile</span><span class="problem">${esc(R.reason)}</span>`; }
  }
  if (B.state !== 'none') {
    if (fixingB) what += `<span class="fine">${B.state === 'queued' ? 'Waiting to repair the backup' : `Repairing the backup ${pct(B.p)}`}</span>${bar(B.p, 'orange')}`;
    else if (B.state === 'done') what += `<span class="done-text">✓ Backup repaired: ${esc(B.reason)}</span>`;
    else what += `<span class="warning"><b>Backup not repaired:</b> ${esc(B.reason)}</span>`;
  }
  if (l.canReconcile) btns += `<button type="button" class="danger" data-act="reconcile" data-id="${l.id}">Reconcile</button>`;
  if (l.canRepairBackup) btns += `<button type="button" class="warn" data-act="repair-backup" data-id="${l.id}">Repair backup…</button>`;
  const sub = [l.take ? `take ${l.take}` : '', l.pair?.backup && ['exact', 'silent'].includes(l.pair.state) ? `backup: ${l.pair.backup}${l.pair.ch ? `, channel ${l.pair.ch + 1}` : ''}` : ''].filter(Boolean).join(' · ');
  return `<div class="line ${cls}" data-line="${l.id}"><div class="icon">${icon}</div><div class="name">${esc(l.name)}${sub ? `<small>${esc(sub)}</small>` : ''}</div><div class="what">${what}</div><div class="btns">${btns}</div></div>`;
}

const cache = new Map();
function renderLines(scan) {
  const box = $('lines');
  if (!scan) { box.innerHTML = ''; cache.clear(); return; }
  if (box.dataset.scan !== scan.id) { box.innerHTML = ''; cache.clear(); box.dataset.scan = scan.id; }
  let take = null, html = [];
  const sorted = [...scan.lines].sort((x, y) => (x.take ?? 1e9) - (y.take ?? 1e9) || x.id - y.id);
  for (const l of sorted) {
    if (l.take !== take) { take = l.take; html.push({ key: `t${take}`, html: `<div class="take-head">${take ? `Take ${take}` : 'Not read'}</div>` }); }
    html.push({ key: `l${l.id}`, html: lineHtml(l) });
  }
  // keep untouched lines as they are (cheap redraws for hundreds of tracks)
  const order = [...box.children];
  if (order.length !== html.length || order.some((el, i) => el.dataset.key !== html[i].key)) {
    box.innerHTML = html.map((h) => h.html.replace(/^<div /, `<div data-key="${h.key}" `)).join('');
    html.forEach((h) => cache.set(h.key, h.html));
    return;
  }
  html.forEach((h, i) => { if (cache.get(h.key) !== h.html) { cache.set(h.key, h.html); order[i].outerHTML = h.html.replace(/^<div /, `<div data-key="${h.key}" `); } });
}
$('lines').addEventListener('click', guard(async (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const id = Number(b.dataset.id);
  if (b.dataset.act === 'reconcile') return api('reconcile', { id });
  if (b.dataset.act === 'repair-backup') {
    const l = S.scan.lines.find((x) => x.id === id);
    const yes = await ask({ title: 'Repair the backup recording?', body: `<p>${esc(l.name)}: ${esc(l.backup.items[0] || '')}${l.backup.count > 1 ? ` and ${l.backup.count - 1} more` : ''}.</p><p class="fine">Reconciler writes the master’s audio for those stretches as new files in the session’s <b>Repaired Backup</b> folder, in the backup’s format. The backup’s own files aren’t changed.</p>`,
      buttons: [['no', 'Cancel'], ['yes', 'Repair the backup', 'warn']] });
    if (yes === 'yes') await api('repair-backup', { id });
  }
}));

// ---- dialogs: one at a time; resolves with the button's value
function ask({ title, body, buttons, wide = false, onOpen }) {
  return new Promise((resolve) => {
    const d = $('dlg');
    $('dlgTitle').textContent = title; $('dlgBody').innerHTML = body;
    $('dlgButtons').innerHTML = buttons.map(([v, label, cls]) => `<button type="button" class="big ${cls || ''}" data-v="${esc(v)}">${esc(label)}</button>`).join('');
    d.classList.toggle('wide', wide);
    const done = (v) => { d.close(); dialogOpen = null; resolve(v); setTimeout(maybeAsk, 50); };
    $('dlgForm').onclick = (e) => { const b = e.target.closest('button[data-v]'); if (b) done(b.dataset.v); };
    d.oncancel = (e) => { e.preventDefault(); done(buttons[0][0]); };
    dialogOpen = title;
    onOpen?.(d);
    d.showModal();
  });
}

function summaryHtml(s) {
  const rows = [['clean', 'match the backup', 'ok'], ['repaired', 'were repaired earlier (clips in Reconciled Audio)', 'ok'], ['errors', 'have master errors (dropouts, silence or stuck samples) to repair', 'problem'], ['differs', 'differ from the backup in places (can’t tell which is right: reported, not repaired)', 'fine'], ['backupErrors', 'are clean, but the backup has errors', 'warning'],
    ['notfound', 'weren’t found in the backup', 'fine'], ['silent', 'are silent', 'fine'], ['approx', 'aren’t sample-identical in the backup', 'fine'], ['failed', 'couldn’t be checked', 'problem']];
  return `<div class="summary">${rows.filter(([k]) => s[k]).map(([k, t, c]) => `<b class="${c}">${s[k]}</b><span>${t}</span>`).join('')}</div>`;
}

async function maybeAsk() {
  const sc = S?.scan;
  if (!sc || dialogOpen) return;
  // the backup sits on a slow drive: copy it to the fastest one first?
  if (sc.stage === 'askCopy' && seen.copy !== sc.id && sc.copyOffer) {
    seen.copy = sc.id;
    const o = sc.copyOffer, gb = (n) => `${Math.round(n / 1e9)} GB`;
    const v = await ask({ title: 'The backup is on a slow drive', body: `<p><b>${esc(o.from)}</b> reads at about <b>${o.mbps} MB/s</b>. Verifying reads many of its files at once, which a slow drive handles far worse than one straight read.</p>
      <p>Copy the backup (${o.files} file${o.files === 1 ? '' : 's'}, ${gb(o.bytes)}) to <b>${esc(o.to.name)}</b> first: ${o.to.measured ? `measured at` : `about`} ${o.to.mbps} MB/s, ${gb(o.to.free)} free. The copy reads it once, straight through at full speed with nothing else reading it (about ${o.minutesCopy} min); verification then starts by itself, from the fast copy.</p>
      <p class="fine">The copy is byte for byte; the backup itself isn’t changed. It’s kept for this backup only and removed when you check another one.</p>`,
      buttons: [['direct', `Check from ${o.from}`], ['copy', `Copy to ${o.to.name}`, 'primary']] });
    await api('copy', { choice: v });
    return;
  }
  // wrong backup folder?
  if (sc.stage === 'confirm' && seen.confirm !== sc.id) {
    seen.confirm = sc.id;
    const v = await ask({ title: 'Is this the right backup?', body: `<p>Only <b>${sc.preflight.found} of ${sc.preflight.total}</b> tracks checked were found in this backup folder.</p><p class="fine">${esc(sc.backup)}</p>`,
      buttons: [['other', 'Choose another backup'], ['go', 'Continue anyway', 'primary']] });
    if (v === 'go') await api('confirm');
    else { await api('cancel'); if (shell) { const p = await shell.pickFolder('backup', $('backup').value); if (p) { $('backup').value = p; $('start').click(); } } else $('backup').focus(); }
    return;
  }
  // verification finished: what to repair (the master only, or the master and the backup)
  if (sc.stage === 'done' && seen.summary !== sc.id) {
    seen.summary = sc.id;
    if (sc.restored) return;                                   // picked up from a save point: already answered
    const s = sc.summary, fixable = sc.lines.filter((l) => l.canReconcile).length, backupFix = sc.lines.filter((l) => l.canRepairBackup).length;
    let pick = fixable ? 'master' : 'both';
    const opts = [
      ...(fixable ? [['master', 'Master only', `Fix the ${fixable} master recording${fixable === 1 ? '' : 's'} with errors: from the backup wherever it has the audio, sample-exact. A dropout no backup has (up to 10 ms) is estimated from the audio either side. The backup is left as it is.`]] : []),
      ...(backupFix ? [['both', 'Repair both', `Fix the masters from the backup, and rebuild the backup’s own faulty stretches (${backupFix} recording${backupFix === 1 ? '' : 's'}) from the masters, in the session’s Repaired Backup folder.`]] : []),
    ];
    const body = `<p>${s.total} recording${s.total === 1 ? '' : 's'} checked in ${sc.takes} take${sc.takes === 1 ? '' : 's'}.</p>${summaryHtml(s)}
      ${opts.length ? `<div class="options">${opts.map(([v, t, d]) => `<label class="pick${v === pick ? ' on' : ''}"><input type="checkbox" name="what" value="${v}"${v === pick ? ' checked' : ''}> <span><b>${t}</b><span class="fine">${d}</span></span></label>`).join('')}</div>` : ''}`;
    const v = await ask({ title: s.errors || s.failed ? 'Verification complete: errors found' : 'Verification complete', body,
      buttons: [['ok', opts.length ? 'Not now' : 'OK'], ...(opts.length ? [['go', 'Reconcile', 'danger']] : [])],
      onOpen: (d) => { const box = d.querySelector('.options'); if (box) box.onchange = (e) => {
        const c = e.target.closest('input[name=what]'); if (!c) return;
        pick = c.checked ? c.value : null;
        for (const x of box.querySelectorAll('input[name=what]')) { if (x !== c) x.checked = false; x.closest('.pick').classList.toggle('on', x.checked); }
      }; } });
    if (v === 'go' && pick) await api('reconcile-all', { includeBackup: pick === 'both' });
    return;
  }
  // silent recordings: delete them, or leave them (every one listed, each can be unticked)
  if (sc.stage === 'done' && seen.summary === sc.id && seen.silent !== sc.id && sc.silent.length && !sc.silentDecision) {
    seen.silent = sc.id;
    await silentFlow(sc);
    return;
  }
  // reconcile finished: into Pro Tools?
  const rc = sc.reconcile;
  if (sc.stage === 'done' && rc.finished && !rc.working && !rc.queued && S.pending?.clips && seen.importAsk !== rc.at) {
    seen.importAsk = rc.at;
    const v = await ask({ title: 'Reconcile complete', body: '<p>Import the corrected sections into your Pro Tools session?</p><p class="fine">Only the corrected sections are imported, with 15 seconds of handles either side, at their exact place in the session.</p>',
      buttons: [['no', 'No'], ['yes', 'Yes', 'primary']] });
    if (v === 'yes') await importFlow();
  }
}

async function silentFlow(sc) {
  const byTake = new Map();
  for (const f of sc.silent) { const k = f.take ? `Take ${f.take}` : 'Other'; if (!byTake.has(k)) byTake.set(k, []); byTake.get(k).push(f); }
  const body = `<p><b>${sc.silent.length}</b> recording${sc.silent.length === 1 ? ' is' : 's are'} silent all the way through (nothing above −70 dBFS):</p>
    <div class="silent-list">${[...byTake].map(([k, fs]) => `<div class="silent-take"><b>${esc(k)}</b>${fs.map((f) => `<label class="pick on"><input type="checkbox" data-name="${esc(f.name)}" checked> <span>${esc(f.name)}</span></label>`).join('')}</div>`).join('')}</div>
    <p class="fine">Delete moves the ticked recordings to the Trash (you can still get them back). Untick any you want to keep. Pro Tools must not have this session open.</p>`;
  let picked = sc.silent.map((f) => f.name);
  const v = await ask({ title: 'Silent recordings', body, buttons: [['keep', 'Do Nothing'], ['delete', 'Delete', 'danger']],
    onOpen: (d) => { d.querySelector('.silent-list').onchange = (e) => {
      const c = e.target.closest('input[data-name]'); if (!c) return;
      c.closest('.pick').classList.toggle('on', c.checked);
      picked = [...d.querySelectorAll('.silent-list input:checked')].map((x) => x.dataset.name);
    }; } });
  if (v !== 'delete' || !picked.length) { await api('silent', { action: 'keep' }); return; }
  try {
    const r = await api('silent', { action: 'delete', names: picked });
    const pl = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    const done = `${r.inProTools ? `${pl(r.moved.length, 'recording')} cleared from Pro Tools’ clip list and moved to the Trash` : `${pl(r.moved.length, 'silent recording')} moved to the Trash`}${r.tracksDeleted?.length ? `; ${pl(r.tracksDeleted.length, 'empty track')} deleted (${r.tracksDeleted.join(', ')})` : ''}`;
    if (r.failed.length) await ask({ title: 'Some weren’t deleted', body: `<p>${esc(done)}. Not deleted:</p><ul>${r.failed.map((f) => `<li>${esc(f.name)}: ${esc(f.reason)}</li>`).join('')}</ul>`, buttons: [['ok', 'OK', 'primary']] });
    else toast(done);
  } catch (e) {
    const again = await ask({ title: 'Not deleted', body: `<p>${esc(e.message)}</p>`, buttons: [['ok', 'Do Nothing'], ['again', 'Try again', 'primary']] });
    if (again === 'again') { seen.silent = null; return maybeAsk(); }
    await api('silent', { action: 'keep' });
  }
}

// ---- import: new tracks, or matched onto the session's tracks (as Setup Sheets' Import / Match)
/** Pro Tools has this session open, or the user opens it now. true = go on. */
async function proToolsReady() {
  let st = (await api('protools')).state;
  if (st === 'this') return true;
  if (st === 'other') {
    await ask({ title: 'Another session is open', body: '<p>Pro Tools has a different session open. Open this session in Pro Tools, then import again.</p>', buttons: [['ok', 'OK', 'primary']] });
    return false;
  }
  const v = await ask({ title: 'Pro Tools isn’t open', body: `<p>The corrected audio goes into the session in Pro Tools. Open <b>${esc((S.pending?.session || '').split('/').pop())}</b> in Pro Tools now?</p><p class="fine">Reconciler waits until the session is open, then carries on.</p>`,
    buttons: [['cancel', 'Cancel'], ['open', 'Open Pro Tools', 'primary']] });
  if (v !== 'open') return false;
  await api('open-session');
  toast('Opening the session in Pro Tools…', 600000);
  for (const end = Date.now() + 5 * 60000; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 3000));
    st = (await api('protools').catch(() => ({ state: 'unknown' }))).state;
    if (st === 'this') { $('toast').hidden = true; await new Promise((r) => setTimeout(r, 2000)); return true; }
  }
  $('toast').hidden = true;
  await ask({ title: 'Pro Tools didn’t open the session', body: '<p>Pro Tools didn’t report the session open within 5 minutes. Open it, then press Import into Pro Tools again.</p>', buttons: [['ok', 'OK', 'primary']] });
  return false;
}

async function importFlow() {
  if (!(await proToolsReady())) return;
  const mode = await ask({ title: 'Where should the corrected audio go?', body: `<div class="choice">
      <button type="button" data-v="new"><b>On new tracks</b><span class="fine">One new track per recorded track, named “… Reconciled”. Your tracks stay as they are.</span></button>
      <button type="button" data-v="match"><b>Match tracks</b><span class="fine">Onto the session’s own tracks, matched by name. You see the match and can change it before anything is imported.</span></button></div>`,
    buttons: [['cancel', 'Cancel']] });
  if (mode === 'cancel') return;
  let chosen = {};
  if (mode === 'match') {
    let base;
    try { base = await api('import/plan'); } catch (e) { await ask({ title: 'Can’t import yet', body: `<p>${esc(e.message)}</p>`, buttons: [['ok', 'OK', 'primary']] }); return; }
    const v = await ask({ title: 'Match tracks', wide: true, body: MATCH_INTRO, buttons: [['cancel', 'Cancel'], ['go', 'Import', 'primary']],
      onOpen: (d) => {
        const table = d.querySelector('.match-wrap');
        table.onchange = (e) => {
          const sel = e.target.closest('select[data-key]'); if (!sel) return;
          chosen[sel.dataset.key] = sel.value;
          table.innerHTML = matchTable(replan(base, chosen));
        };
        table.innerHTML = matchTable(replan(base, chosen));
      } });
    if (v !== 'go') return;
  }
  toast('Importing into Pro Tools…', 60000);
  const r = await api('import', { mode, chosen }).catch((e) => ({ state: 'failed', error: e.message }));
  $('toast').hidden = true;
  if (r.state === 'done') {
    const un = r.unplaced?.length ? `<p class="warning">Not imported (${r.unplaced.length}):</p><ul>${r.unplaced.map((u) => `<li>${esc(u.track)}: ${esc(u.reason)}</li>`).join('')}</ul><p class="fine">Those clips are in the session’s Reconciled Audio folder.</p>` : '';
    await ask({ title: 'Imported into Pro Tools', body: `<p><b>${r.placed}</b> corrected section${r.placed === 1 ? '' : 's'} placed${r.tracks.length ? ` on ${esc(r.tracks.join(', '))}` : ''}, each with a marker.</p>${r.created.length ? `<p class="fine">New tracks: ${esc(r.created.join(', '))}</p>` : ''}${un}`, buttons: [['ok', 'OK', 'primary']] });
  } else await ask({ title: r.state === 'refused' ? 'Not imported' : 'Import failed', body: `<p>${esc(r.error)}</p><p class="fine">Nothing in the session was changed by Reconciler${r.state === 'refused' ? '' : ' after the error'}.</p>`, buttons: [['ok', 'OK'], ['again', 'Try again', 'primary']] }).then((v) => (v === 'again' ? importFlow() : null));
}
// the page's own copy of the match, so a changed "Into" shows at once (the service checks it again on import)
function replan(p, chosen) {
  const taken = new Map();
  const rows = p.rows.map((r) => ({ ...r }));
  const names = (r) => r.split ?? (r.dest === 'new' ? [] : [r.dest]);
  for (const r of rows) if (chosen[r.key] !== undefined) {
    const c = chosen[r.key];
    if (c.startsWith('split:')) { r.split = c.slice(6).split('|'); r.dest = r.split.join(' + '); } else { r.split = undefined; r.dest = c; }
    r.how = r.dest === 'new' ? 'new track (chosen)' : 'chosen'; for (const n of names(r)) taken.set(n, r);
  }
  for (const r of rows) if (chosen[r.key] === undefined && r.dest !== 'new') { if (names(r).some((n) => taken.has(n))) { r.dest = 'new'; r.split = undefined; r.how = 'no match'; } else for (const n of names(r)) taken.set(n, r); }
  return { ...p, rows };
}
function matchOf(r) {
  if (r.dest === 'new') return r.how === 'new track (chosen)' ? ['new', 'New track'] : ['none', 'No match: new track'];
  if (r.how === 'same name') return ['same', 'Same name'];
  if (r.how === 'close name') return ['close', 'Close name'];
  if (r.how === 'best match') return ['close', 'Best match'];
  return ['set', 'Assigned'];
}
const MATCH_INTRO = '<p class="fine">Each recorded track goes onto the track named under Into. Change any of them; tracks with no match get a new track.</p><div class="match-wrap"></div>';
function matchTable(p) {
  const usedBy = new Map(p.rows.filter((r) => r.dest !== 'new').flatMap((r) => (r.split ?? [r.dest]).map((n) => [n, r.track])));
  const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  // a stereo recording can also go onto two mono tracks named "<track> L" / "<track> R" (each side on its own)
  const pairs = (r) => {
    if (r.width !== 2) return [];
    const mono = p.tracks.filter((t) => t.width === 1), find = (ws) => mono.find((t) => ws.some((w) => key(t.name) === key(`${r.track} ${w}`)));
    const l = find(['L', 'Left', 'Lt']), rt = find(['R', 'Right', 'Rt']);
    const out = l && rt ? [[l.name, rt.name]] : [];
    if (r.split && !out.some(([a, b]) => a === r.split[0] && b === r.split[1])) out.push(r.split);
    return out;
  };
  return `<table class="match-table"><thead><tr><th>Recorded track</th><th>Sections</th><th>Match</th><th>Into</th></tr></thead><tbody>${p.rows.map((r) => {
    const [k, label] = matchOf(r), fits = p.tracks.filter((t) => t.width === r.width);
    return `<tr><td><b>${esc(r.track)}</b> <span class="fine">${r.width === 2 ? 'stereo' : 'mono'}</span></td><td>${r.clips}</td><td><span class="match m-${k}">${esc(label)}</span></td>
      <td><select data-key="${esc(r.key)}"><option value="new" ${r.dest === 'new' ? 'selected' : ''}>New track</option>${pairs(r).length ? `<optgroup label="Two mono tracks (L and R)">${pairs(r).map(([a, b]) => `<option value="split:${esc(a)}|${esc(b)}" ${r.split?.[0] === a && r.split?.[1] === b ? 'selected' : ''}>${esc(a)} + ${esc(b)}</option>`).join('')}</optgroup>` : ''}<optgroup label="Session tracks">${fits.map((t) => `<option value="${esc(t.name)}" ${t.name === r.dest ? 'selected' : ''}>${esc(t.name)}${usedBy.has(t.name) && t.name !== r.dest ? ` (${esc(usedBy.get(t.name))})` : ''}</option>`).join('')}</optgroup></select></td></tr>`;
  }).join('')}</tbody></table>`;
}

// ---- the whole page
function render() {
  fillFolders();
  const sc = S.scan;
  const running = sc && !['done', 'error'].includes(sc.stage);
  $('status').innerHTML = !S.engine ? '<b class="problem">Engine missing</b>' : sc?.reconcile.working ? `<b>Reconciling…</b>` : running ? '<b>Working…</b>' : '<b class="ok">Ready</b>';
  $('start').textContent = sc ? 'Verify again' : 'Verify';
  $('start').disabled = !!running || !!sc?.reconcile.working;
  $('cancel').hidden = !running;
  const lines = sc?.lines ?? [];
  $('showReconciled').hidden = !lines.some((l) => l.repair.files);
  $('showRepaired').hidden = !lines.some((l) => l.backupRepair.files);
  const st = $('stage');
  st.hidden = !sc;
  if (sc) {
    $('stageText').innerHTML = sc.stage === 'error' ? `<span class="problem">${esc(sc.error)}</span>` : esc(sc.stageText);
    $('stageBar').style.width = pct(sc.progress);
    $('stageCount').textContent = sc.lines.length ? `${sc.lines.length} recording${sc.lines.length === 1 ? '' : 's'} · ${sc.takes} take${sc.takes === 1 ? '' : 's'} · ${sc.backupFiles} backup file${sc.backupFiles === 1 ? '' : 's'}` : '';
  }
  // corrected audio not in Pro Tools yet: always offered, also after a restart or for an earlier run
  const pd = S.pending, importing = S.import?.state === 'working';
  $('pending').hidden = !pd?.clips || !!sc?.reconcile.working;
  if (pd?.clips) {
    $('pendingText').textContent = `${pd.clips} corrected clip${pd.clips === 1 ? '' : 's'} (${pd.tracks} track${pd.tracks === 1 ? '' : 's'}) not imported into Pro Tools yet`;
    $('pendingNote').textContent = `In ${(pd.session || '').split('/').pop()}’s Reconciled Audio folder.${sc?.restored ? ' Picked up from the save point after Reconciler closed unexpectedly.' : ''}`;
    $('importNow').disabled = importing;
    $('importNow').textContent = importing ? 'Importing…' : 'Import into Pro Tools…';
  }
  if (pd?.clips) $('showReconciled').hidden = false;
  renderLines(sc);
  maybeAsk();
}

if (!TOKEN) $('status').innerHTML = '<b class="problem">Open Reconciler from its app</b>';
connect();
