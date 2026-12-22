// Takes silent recordings out of the open Pro Tools session, with Pro Tools left open (user, Dec 21: "you clear it
// from the regions bin ... you don't need to quit pro tools to do that", then "after it's cleared from the regions
// bin then you delete the files and track").
//
// For each silent file: its place as recorded (the BWF time reference and length) on the track it was recorded on
// (Pro Tools names a recording "<track>_<take>") is selected exactly (SelectTracksByName + SetTimelineSelection, in
// samples). Pro Tools doesn't let a third-party app read playlists (GetPlaylistElements is private API), so the proof
// is the clip list: it follows that selection, and before anything is cleared Reconciler reads which files it has
// selected (GetFileLocation, SelectedClipsClipsList) and goes on only if that is the silent file and nothing else (a
// moved clip, other audio in the range or an edit group reaching other tracks: nothing is pressed). Then Clip > Clear
// (Shift-Cmd-B) and "Remove" in Pro Tools' own dialog (PTSL has no command for it), and the clip list is read again:
// only the silent files' clips may be gone (anything else: Undo, and stop). The caller then moves the files to the
// Trash. A track is deleted only when it held a silent clip and holds no clip at all afterwards (contains_clips).
//
// Refused unless Pro Tools is stopped (checked before every change) and the open session is the one checked.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { ImportRefused, assertStopped, connect, pages } from './import.mjs';
import { runEngine } from './engine.mjs';

const TRACKS = { track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }] };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const on = (v) => v === true || /SetExplicitly|SetImplicitly|^TAState_Set/.test(String(v ?? ''));
const lc = (x) => String(x ?? '').toLowerCase();
/** The track a recording was made on, from Pro Tools' file name: "ROUGH MIX_01" → "ROUGH MIX". */
export const trackOfFile = (f) => path.basename(f).replace(/\.wav$/i, '').replace(/_\d+(?:[ .][LR])?$/i, '');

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
/** Seconds since the last keyboard or mouse input on this Mac. */
function idleSeconds() {
  return new Promise((resolve) => execFile('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], (e, out) => {
    const m = /"HIDIdleTime" = (\d+)/.exec(String(out)); resolve(m ? Number(m[1]) / 1e9 : 99);
  }));
}
export async function pressClear(pid, button = 'Remove') {
  const hook = process.env.RECONCILE_CLEAR_CMD;                     // tests: a stand-in for the keyboard
  // Pro Tools comes to the front for one key press: wait for a 2 s pause in typing so no keystroke of the user's lands there
  if (!hook) for (const end = Date.now() + 120000; Date.now() < end && (await idleSeconds()) < 2; ) await new Promise((r) => setTimeout(r, 250));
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

// Options › "Link Track and Edit Selection": with it off, selecting a track doesn't move the edit selection there.
// Read and set through the menu's accessibility (no key press, Pro Tools stays in the background).
const LINK_SCRIPT = `
on run argv
  set pid to (item 1 of argv) as integer
  set want to item 2 of argv
  tell application "System Events"
    tell (first process whose unix id is pid)
      set mi to menu item "Link Track and Edit Selection" of menu "Options" of menu bar item "Options" of menu bar 1
      set was to ((value of attribute "AXMenuItemMarkChar" of mi) is not missing value)
      if (want is "on" and not was) or (want is "off" and was) then perform action "AXPress" of mi
      if was then return "on"
      return "off"
    end tell
  end tell
end run`;
/** Sets Link Track and Edit Selection; returns what it was ('on' | 'off'), or null where it can't be read (tests). */
export function linkTrackEdit(pid, want) {
  if (process.env.RECONCILE_CLEAR_CMD) return Promise.resolve(null);
  return new Promise((resolve) => execFile('/usr/bin/osascript', ['-e', LINK_SCRIPT, String(pid), want], { timeout: 60000 }, (e, out) => resolve(e ? null : String(out).trim())));
}

async function tracksOf(ptsl) {
  return pages(ptsl, 'CId_GetTrackList', ['track_list'], TRACKS);
}
async function fileIds(ptsl, filter) {
  return pages(ptsl, 'CId_GetFileLocation', ['file_locations'], { file_filters: [filter] });
}

/**
 * files: the silent recordings' paths. pid: the Pro Tools process. Returns { cleared: [path], notInSession: [path],
 * kept: [{ file, reason }], tracksDeleted: [name] }. Throws ImportRefused for a reason the user can act on.
 */
export async function clearSilent({ files, pid, press = pressClear, log = () => {}, ...where }) {
  const kept = [], cleared = [], notInSession = [], tracksDeleted = [];
  const keep = (f, reason) => { if (!kept.some((k) => k.file === f)) kept.push({ file: f, reason }); };
  // where each was recorded
  const pr = await runEngine(['probe', ...files]);
  const place = new Map(files.map((f, i) => [f, pr.lines[i]?.ok ? { s: Number(pr.lines[i].tref ?? 0), e: Number(pr.lines[i].tref ?? 0) + Number(pr.lines[i].frames ?? 0) } : null]));
  const ptsl = await connect(where);
  let linkWas = null;
  try {
    await assertStopped(ptsl);
    const locs = await fileIds(ptsl, 'FLTFilter_AllFiles');
    const idOf = new Map();
    for (const f of files) { const l = locs.find((x) => x.path && same(x.path, f)); if (l) idOf.set(f, l.file_id); else notInSession.push(f); }
    if (!idOf.size) return { cleared, notInSession, kept, tracksDeleted };
    const silentIds = new Set(idOf.values());
    const clipsNow = async () => pages(ptsl, 'CId_GetClipList', ['clip_list', 'clips']);
    const target = new Set((await clipsNow()).filter((c) => silentIds.has(c.file_id)).map((c) => c.clip_id));
    const tracks = await tracksOf(ptsl);
    const held = new Set();
    // the edit selection must follow the track selected below; the user's setting is put back at the end
    linkWas = await linkTrackEdit(pid, 'on');

    for (const [f, id] of idOf) {
      const pl = place.get(f), name = trackOfFile(f);
      const t = tracks.find((x) => x.name === name) ?? tracks.find((x) => lc(x.name) === lc(name));
      if (!pl || !(pl.e > pl.s)) { keep(f, 'its recorded place couldn’t be read'); continue; }
      if (!t) { keep(f, `the session has no track “${name}”`); continue; }
      if (on(t.track_attributes?.is_hidden)) { keep(f, `its track “${t.name}” is hidden: show it, then delete again`); continue; }
      if (on(t.track_attributes?.is_inactive)) { keep(f, `its track “${t.name}” is inactive: make it active, then delete again`); continue; }
      await assertStopped(ptsl);
      await ptsl.call('CId_SelectTracksByName', { track_names: [t.name], selection_mode: 'SM_Replace' });
      await ptsl.call('CId_SetTimelineSelection', { in_time: String(pl.s), out_time: String(pl.e), location_type: 'TLType_Samples' });
      const sel = await ptsl.call('CId_GetTimelineSelection', { location_type: 'TLType_Samples' });
      if (Number(sel.in_time) !== pl.s || Number(sel.out_time) !== pl.e) { keep(f, 'Pro Tools didn’t take the selection'); continue; }
      const editOn = (await tracksOf(ptsl)).find((x) => x.name === t.name);
      if (editOn && !on(editOn.track_attributes?.has_edit_selection) && !on(editOn.track_attributes?.is_selected)) { keep(f, `Pro Tools kept the edit selection off “${t.name}”`); continue; }
      // the clip list's selection, read back: this silent file only, or nothing is pressed
      const picked = await fileIds(ptsl, 'FLTFilter_SelectedClipsClipsList');
      const foreign = picked.filter((x) => !silentIds.has(x.file_id));
      if (foreign.length) { keep(f, `other audio is selected with it (${path.basename(foreign[0].path ?? 'another file')}): other clips in that range on “${t.name}”, or an edit group`); continue; }
      if (!picked.some((x) => x.file_id === id)) { keep(f, `it isn’t at its recorded place on “${t.name}” (moved?), or Pro Tools’ clip list doesn’t follow the edit selection (Preferences › Editing)`); continue; }

      const ids0 = new Set((await clipsNow()).map((c) => c.clip_id));
      await assertStopped(ptsl);
      log(`clearing ${path.basename(f)} from the clip list (${t.name}, ${pl.s}–${pl.e})`);
      const res = await press(pid, 'Remove');
      if (res === 'notfront') throw new ImportRefused('Pro Tools didn’t come to the front, so Clear wasn’t pressed. Nothing was changed.');
      if (res === 'unexpected') throw new ImportRefused('Pro Tools showed a different dialog than Clear; it was cancelled. Nothing was changed.');
      if (res !== 'clicked') throw new ImportRefused('Pro Tools didn’t open its Clear dialog. Nothing was changed.');
      // Pro Tools updates the list a moment later
      let after = ids0;
      for (let i = 0; i < 50; i++) { after = new Set((await clipsNow()).map((c) => c.clip_id)); if ([...ids0].some((c) => !after.has(c))) break; await new Promise((x) => setTimeout(x, 100)); }
      const gone = [...ids0].filter((c) => !after.has(c));
      const wrong = gone.filter((c) => !target.has(c));
      if (wrong.length) {
        let undone = false;
        try { await ptsl.call('CId_Undo', { levels: 1 }); const back = new Set((await clipsNow()).map((c) => c.clip_id)); undone = wrong.every((c) => back.has(c)); } catch {}
        throw new Error(`Pro Tools removed ${wrong.length} clip${wrong.length === 1 ? '' : 's'} that weren’t silent. ${undone ? 'Undone: they are back.' : 'Use Edit › Undo in Pro Tools now.'}`);
      }
      if (!gone.length) { keep(f, 'Pro Tools removed nothing'); continue; }
      held.add(t.name);
    }

    // a file is done once no clip of it is left in the session
    const left = await clipsNow();
    for (const [f, id] of idOf) {
      if (kept.some((k) => k.file === f)) continue;
      const rest = left.filter((c) => c.file_id === id);
      if (rest.length) keep(f, `${rest.length} of its clip${rest.length === 1 ? ' is' : 's are'} still in the clip list (not at its recorded place): clear ${rest.length === 1 ? 'it' : 'them'} there`);
      else cleared.push(f);
    }
    // tracks that held a silent clip and now hold no clip at all
    const empty = (await tracksOf(ptsl)).filter((t) => held.has(t.name) && t.track_attributes?.contains_clips === false);
    if (empty.length) {
      await assertStopped(ptsl);
      try {
        await ptsl.call('CId_DeleteTracks', { track_names: empty.map((t) => t.name) });
        tracksDeleted.push(...empty.map((t) => t.name));
      } catch (e) { log(`tracks not deleted: ${e.message}`); }
    }
    return { cleared, notInSession, kept, tracksDeleted };
  } finally {
    if (linkWas === 'off') await linkTrackEdit(pid, 'off');
    ptsl.close();
  }
}
