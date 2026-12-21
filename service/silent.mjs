// Takes silent recordings out of the open Pro Tools session, with Pro Tools left open (user, Dec 21: "you clear it
// from the regions bin ... you don't need to quit pro tools to do that", then "after it's cleared from the regions
// bin then you delete the files and track").
//
// For each silent file: its clips on the timeline (GetTrackPlaylists / GetPlaylistElements, by the clip ids whose
// file_id is that file's) are selected exactly (SelectTracksByName + SetTimelineSelection, in samples). Pro Tools'
// clip list follows that selection; before anything is cleared, Reconcile reads which files the clip list has
// selected (GetFileLocation, SelectedClipsClipsList) and goes on only if they are silent files, nothing else. Then
// Clip > Clear (Shift-Cmd-B) and "Remove" in Pro Tools' own dialog (PTSL has no command for it), and the clip list is
// read again: only the silent files' clips may be gone (anything else: Undo, and stop). The caller then moves the
// files to the Trash. A track is deleted only when it held silent clips and nothing is left on any of its playlists.
//
// Refused unless Pro Tools is stopped (checked before every change) and the open session is the one checked.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { ImportRefused, assertStopped, connect, pages } from './import.mjs';

const TRACKS = { track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }] };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const on = (v) => v === true || /SetExplicitly|SetImplicitly|^TAState_Set/.test(String(v ?? ''));
const n = (loc) => Number(loc?.location ?? NaN);

// Pro Tools' Clear dialog, through System Events (needs Accessibility for Reconcile). Checks the dialog is the one
// meant ("REMOVE selected clips ...") before pressing; anything else is cancelled.
const CLEAR_SCRIPT = `
on run argv
  set pid to (item 1 of argv) as integer
  set choice to item 2 of argv
  tell application "System Events"
    set p to first process whose unix id is pid
    set frontmost of p to true
    repeat 20 times
      if frontmost of p then exit repeat
      delay 0.1
    end repeat
    if not (frontmost of p) then return "notfront"
    keystroke "b" using {command down, shift down}
    repeat 40 times
      delay 0.1
      repeat with w in (windows of p)
        if (exists button "Move to Trash" of w) and (exists button "Remove" of w) then
          set txt to ""
          repeat with t in (static texts of w)
            set txt to txt & (value of t as text) & " "
          end repeat
          if txt contains "REMOVE selected clips" then
            click button choice of w
            return "clicked"
          end if
          click button "Cancel" of w
          return "unexpected"
        end if
      end repeat
    end repeat
    return "nodialog"
  end tell
end run`;

/** Presses Clear in Pro Tools (pid) and the dialog's button. Returns 'clicked' | 'nodialog' | 'notfront' | 'unexpected'. */
export function pressClear(pid, button = 'Remove') {
  const hook = process.env.RECONCILE_CLEAR_CMD;                     // tests: a stand-in for the keyboard
  const [cmd, args] = hook ? [JSON.parse(hook)[0], [...JSON.parse(hook).slice(1), button]] : ['/usr/bin/osascript', ['-e', CLEAR_SCRIPT, String(pid), button]];
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: 20000 }, (e, out, err) => {
    if (!e) return resolve(String(out).trim());
    if (/-1719|-25211|assistive|not allowed/i.test(String(err))) {
      execFile('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'], () => {});
      return reject(new ImportRefused('Reconciler needs Accessibility to press Clear in Pro Tools. Turn Reconciler on in System Settings › Privacy & Security › Accessibility (opened for you), then delete again.'));
    }
    reject(new Error(`Couldn’t press Clear in Pro Tools: ${String(err || e.message).trim()}`));
  }));
}

async function tracksOf(ptsl) {
  return pages(ptsl, 'CId_GetTrackList', ['track_list'], TRACKS);
}
async function fileIds(ptsl, filter) {
  return pages(ptsl, 'CId_GetFileLocation', ['file_locations'], { file_filters: [filter] });
}
/** Every element on every playlist of a track: [{ s, e, clips: [clip_id], main }]. */
async function elementsOf(ptsl, t) {
  const out = [];
  for (const pl of await pages(ptsl, 'CId_GetTrackPlaylists', ['playlists'], { track_id: t.id })) {
    const els = await pages(ptsl, 'CId_GetPlaylistElements', ['elements_list'], { playlist_id: pl.playlist_id, time_format: 'TLType_Samples' });
    for (const el of els) {
      const clips = (el.channel_clips ?? []).filter((c) => !c.is_null && c.clip_id).map((c) => c.clip_id);
      if (!clips.length) continue;
      const s = Number.isFinite(n(el.start_time)) ? n(el.start_time) : n(el.element_location);
      out.push({ s, e: n(el.end_time), clips, main: !!pl.is_target || /Main$/.test(String(pl.playlist_type)) });
    }
  }
  return out;
}

/**
 * files: the silent recordings' paths. pid: the Pro Tools process. Returns { cleared: [path], notInSession: [path],
 * kept: [{ file, reason }], tracksDeleted: [name] }. Throws ImportRefused for a reason the user can act on.
 */
export async function clearSilent({ files, pid, press = pressClear, log = () => {}, ...where }) {
  const ptsl = await connect(where);
  const kept = [], cleared = [], notInSession = [], tracksDeleted = [];
  const keep = (f, reason) => { if (!kept.some((k) => k.file === f)) kept.push({ file: f, reason }); };
  try {
    await assertStopped(ptsl);
    // which session file each silent recording is, and its clips
    const locs = await fileIds(ptsl, 'FLTFilter_AllFiles');
    const idOf = new Map();
    for (const f of files) { const l = locs.find((x) => x.path && same(x.path, f)); if (l) idOf.set(f, l.file_id); else notInSession.push(f); }
    if (!idOf.size) return { cleared, notInSession, kept, tracksDeleted };
    const silentIds = new Set(idOf.values());
    const fileOfId = new Map([...idOf].map(([f, id]) => [id, f]));
    const clipsNow = async () => pages(ptsl, 'CId_GetClipList', ['clip_list', 'clips']);
    const before = await clipsNow();
    const target = new Map(before.filter((c) => silentIds.has(c.file_id)).map((c) => [c.clip_id, fileOfId.get(c.file_id)]));

    // where they are on the timeline
    const tracks = await tracksOf(ptsl);
    const els = new Map();
    for (const t of tracks) els.set(t.id, await elementsOf(ptsl, t));
    const isTarget = (el) => el.clips.every((c) => target.has(c));
    const ranges = new Map();                                       // "s-e" → { s, e, tracks: Set(name), files: Set }
    const held = new Set();                                         // tracks that hold silent clips
    for (const t of tracks) for (const el of els.get(t.id)) {
      if (!el.clips.some((c) => target.has(c))) continue;
      held.add(t.id);
      const fs_ = new Set(el.clips.filter((c) => target.has(c)).map((c) => target.get(c)));
      if (!el.main) continue;                                       // alternate playlists: cleared with the clip itself
      if (!isTarget(el)) { for (const f of fs_) keep(f, `it shares a clip with other audio on “${t.name}”`); continue; }
      if (on(t.track_attributes?.is_hidden)) { for (const f of fs_) keep(f, `its track “${t.name}” is hidden: show it, then delete again`); continue; }
      if (on(t.track_attributes?.is_inactive)) { for (const f of fs_) keep(f, `its track “${t.name}” is inactive: make it active, then delete again`); continue; }
      const overlap = els.get(t.id).some((o) => o !== el && o.main && o.s < el.e && o.e > el.s && !isTarget(o));
      if (overlap) { for (const f of fs_) keep(f, `other audio overlaps it on “${t.name}”`); continue; }
      const k = `${el.s}-${el.e}`;
      if (!ranges.has(k)) ranges.set(k, { s: el.s, e: el.e, tracks: new Set(), files: new Set() });
      ranges.get(k).tracks.add(t.name); for (const f of fs_) ranges.get(k).files.add(f);
    }

    for (const r of ranges.values()) {
      if ([...r.files].every((f) => kept.some((k) => k.file === f))) continue;
      await assertStopped(ptsl);
      await ptsl.call('CId_SelectTracksByName', { track_names: [...r.tracks], selection_mode: 'SM_Replace' });
      await ptsl.call('CId_SetTimelineSelection', { in_time: String(r.s), out_time: String(r.e), location_type: 'TLType_Samples' });
      const sel = await ptsl.call('CId_GetTimelineSelection', { location_type: 'TLType_Samples' });
      if (Number(sel.in_time) !== r.s || Number(sel.out_time) !== r.e) { for (const f of r.files) keep(f, 'Pro Tools didn’t take the selection'); continue; }
      // every track the selection reached (edit groups extend it) must hold nothing there but silent clips
      const reached = (await tracksOf(ptsl)).filter((t) => on(t.track_attributes?.has_edit_selection) || on(t.track_attributes?.is_selected));
      const stray = reached.find((t) => (els.get(t.id) ?? []).some((o) => o.main && o.s < r.e && o.e > r.s && !isTarget(o)));
      if (stray) { for (const f of r.files) keep(f, `the selection also reaches “${stray.name}”, which has audio there (an edit group?)`); continue; }
      // the clip list's selection, read back: silent files only, or nothing is pressed
      const picked = await fileIds(ptsl, 'FLTFilter_SelectedClipsClipsList');
      const foreign = picked.filter((x) => !silentIds.has(x.file_id));
      if (foreign.length) { for (const f of r.files) keep(f, `the clip list also has ${path.basename(foreign[0].path ?? 'another file')} selected`); continue; }
      if (!picked.length) throw new ImportRefused('Pro Tools’ clip list doesn’t follow the timeline selection. Turn on Preferences › Editing › “Clip List Selection Follows Edit Selection”, then delete again.');

      const ids0 = new Set((await clipsNow()).map((c) => c.clip_id));
      await assertStopped(ptsl);
      log(`clearing ${[...r.files].map((f) => path.basename(f)).join(', ')} from the clip list`);
      const res = await press(pid, 'Remove');
      if (res === 'notfront') throw new ImportRefused('Pro Tools didn’t come to the front, so Clear wasn’t pressed. Nothing was changed.');
      if (res === 'unexpected') throw new ImportRefused('Pro Tools showed a different dialog than Clear; it was cancelled. Nothing was changed.');
      if (res !== 'clicked') throw new ImportRefused('Pro Tools didn’t open its Clear dialog. Nothing was changed.');
      // Pro Tools updates the list a moment later
      let after = null;
      for (let i = 0; i < 50; i++) { after = new Set((await clipsNow()).map((c) => c.clip_id)); if ([...ids0].some((c) => !after.has(c))) break; await new Promise((x) => setTimeout(x, 100)); }
      const gone = [...ids0].filter((c) => !after.has(c));
      const wrong = gone.filter((c) => !target.has(c));
      if (wrong.length) {
        let undone = false;
        try { await ptsl.call('CId_Undo', { levels: 1 }); const back = new Set((await clipsNow()).map((c) => c.clip_id)); undone = wrong.every((c) => back.has(c)); } catch {}
        throw new Error(`Pro Tools removed ${wrong.length} clip${wrong.length === 1 ? '' : 's'} that weren’t silent. ${undone ? 'Undone: they are back.' : 'Use Edit › Undo in Pro Tools now.'}`);
      }
      if (!gone.length) { for (const f of r.files) keep(f, 'Pro Tools removed nothing'); continue; }
    }

    // a file is done once no clip of it is left in the session
    const left = await clipsNow();
    for (const [f, id] of idOf) {
      if (kept.some((k) => k.file === f)) continue;
      const rest = left.filter((c) => c.file_id === id);
      if (rest.length) keep(f, `${rest.length} of its clip${rest.length === 1 ? ' is' : 's are'} still in the clip list (not on the timeline): clear ${rest.length === 1 ? 'it' : 'them'} there`);
      else cleared.push(f);
    }
    // tracks that held silent clips and now hold nothing at all
    const empty = [];
    for (const t of tracks.filter((x) => held.has(x.id))) if (!(await elementsOf(ptsl, t)).length) empty.push(t);
    if (empty.length) {
      await assertStopped(ptsl);
      try {
        await ptsl.call('CId_DeleteTracks', { track_names: empty.map((t) => t.name) });
        tracksDeleted.push(...empty.map((t) => t.name));
      } catch (e) { log(`tracks not deleted: ${e.message}`); }
    }
    return { cleared, notInSession, kept, tracksDeleted };
  } finally { ptsl.close(); }
}
