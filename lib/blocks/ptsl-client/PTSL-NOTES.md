# PTSL: what it can and can't do (learned on Pro Tools 25.12.1)

Field notes from building a setup-sheet → Pro Tools import with [client.mjs](client.mjs) and testing it against a
real Pro Tools. The README covers the client; this file covers Pro Tools' side: the commands, how they behave,
and what isn't there.

## The 160 commands (Pro Tools 25.12.1.133)

Session: CreateSession, OpenSession, CloseSession, SaveSession, SaveSessionAs, GetSessionName, GetSessionPath,
GetSessionIDs, GetSessionSampleRate / BitDepth / AudioFormat / InterleavedState / Length / StartTime /
TimeCodeRate / FeetFramesRate / AudioRatePullSettings / VideoRatePullSettings / SystemDelayInfo, and their Set
versions where they exist; Import, ImportAudioToClipList, ImportVideo, UpdateVideo, RefreshAllModifiedAudioFiles,
RefreshTargetAudioFiles, GetFileLocation, GetMediaFileInfo.

Tracks: GetTrackList, CreateNewTracks, DeleteTracks, RenameTargetTrack, SelectTracksByName,
ExtendSelectionToTargetTracks, SetTrackColor, GetColorPalette, SetTrackHeight, SetTrackHiddenState,
SetTrackInactiveState, SetTrackMuteState, SetTrackSoloState, SetTrackSoloSafeState, SetTrackRecordEnableState,
SetTrackRecordSafeEnableState, SetTrackInputMonitorState, SetTrackOnlineState, SetTrackOpenState,
SetTrackFrozenState, SetTrackDSPModeSafeState, SetTrackSmartDspState, SetTrackTimebase, GetTrackPlaylists,
GetPlaylistElements, GetTrackControlInfo, GetTrackControlBreakpoints, SetTrackControlBreakpoints.

Routing: **SetTrackMainOutputAssignments** (track_ids / track_names + signalpath_ids) and **CreateSignalPath**
(signalpath_name, signalpath_type, signalpath_format), GetMonitorOutputPath, GetExportMixSourceList.

Transport and modes: GetTransportState, GetTransportArmed, TogglePlayState, ToggleRecordEnable, PlayHalfSpeed,
RecordHalfSpeed, Get/SetPlaybackMode, Get/SetRecordMode, BeginScrub / ContinueScrub / EndScrub.

Markers: GetMemoryLocations, CreateMemoryLocation, EditMemoryLocation, ClearMemoryLocation,
ClearAllMemoryLocations, SelectMemoryLocation, Get/SetMemoryLocationsManageMode.

Editing and clips: Cut, Copy, Paste, Clear (and their Special versions), DuplicateSelection, RepeatSelection,
TrimToSelection, ConsolidateClip, CreateAudioClips, CreateFadesBasedOnPreset, GroupClips, UngroupClips,
UngroupAllClips, RegroupClips, RenameSelectedClip, RenameTargetClip, SelectAllClipsOnTrack, GetClipList, Spot,
SpotClipsByID, Undo, Redo, UndoAll, RedoAll, ClearUndoQueue, Get/SetEditMode, Get/SetEditModeOptions,
Get/SetEditTool, Get/SetTimelineSelection, GetEditSelection, RecallZoomPreset.

Time: GetTimeAsType, AddLengthToLocation, AddLengthToPosition, SubtractLocations, SubtractPositions,
Get/SetMainCounterFormat, Get/SetSubCounterFormat.

Export: ExportMix, BounceTrack, ExportClipsAsFiles, ExportSelectedTracksAsAAFOMF, ExportSessionInfoAsText,
WriteSelectedTranscriptionToJSONFile.

**Batch jobs:** CreateBatchJob, GetBatchJobStatus, CompleteBatchJob, CancelBatchJob, GetTaskStatus.

Connection and the rest: HostReadyCheck, GetPTSLVersion, RegisterConnection, EnableAPI, ExchangePublicKeys,
SubscribeToEvents, UnsubscribeFromEvents, PollEvents, InstallMenuHandler, UninstallMenuHandler,
GetDynamicProperties, EnableCueProVideoPlugIn.

## What isn't there

- **No track input, no sends, no plug-in inserts** (no command reads or sets them), and nothing live for faders,
  pans or plug-in parameters. Inputs, sends and inserts can be set through the Mix window with Accessibility
  ([daw/protools-mix-window](../protools-mix-window)); live faders and pans through a control surface
  ([daw/mackie-control](../mackie-control)).
- **No track comments.** The Mix window's comment field can't be set through Accessibility either.
- **No playback engine choice.** It's the user's setting in Pro Tools.
- **Output only through signal paths:** `SetTrackMainOutputAssignments` takes signal path ids, which come from
  `CreateSignalPath` or from the session's I/O. The Mix window's output menu is simpler for most cases.

## Batch jobs: many commands as one action

Without a batch, every rename or colour runs on its own and the session redraws after each one: it looks like
someone clicking very fast. With a batch, Pro Tools shows **one modal progress window** (your job's name and
description, a bar, Cancel). The session can't be touched while it runs, and 8 track changes took about 2 s.

```js
const { id } = await ptsl.call('CId_CreateBatchJob', { job: { name: 'My App', description: 'Preparing "Show" from the setup sheet',
  timeout: 600000, is_cancelable: true, cancel_on_failure: true } });
try {
  for (const [i, s] of steps.entries()) await ptsl.call(s.cid, s.body, { batch: { id, progress: ((i + 1) / steps.length) * 100 } });
  await ptsl.call('CId_CompleteBatchJob', { id });
} catch (e) { await ptsl.call('CId_CancelBatchJob', { id }).catch(() => {}); throw e; }
```

- A request joins the batch through its header: `versioned_request_header_json =
  '{"batch_job_header":{"id":"…","progress":50}}'`. `client.mjs` does this when you pass `{ batch }`.
- `progress` (0–100) moves the bar in Pro Tools' window.
- **Keep session-level commands out of a batch:** CreateSession, CloseSession and SaveSession open, close or write
  the session. Run them before and after.
- Cancel in Pro Tools makes the next call fail with a message containing "cancel". Report that as cancelled by
  the person, not as an error.
- The modal window blocks the Mix window too: run Accessibility work after `CompleteBatchJob`, never during it.
- If `CreateBatchJob` fails (an older Pro Tools), run the same commands one at a time.

## Behaviour worth knowing

- **CreateSession** needs `is_cloud_project: false` and `create_from_aaf: false`. With a template it also needs
  `create_from_template: true`, `template_group` (the folder under Session Templates) and `template_name` (the
  file name without `.ptxt`).
  - Pro Tools only creates sessions from templates in its Session Templates folders
    (`~/Documents/Pro Tools/Session Templates/<group>/` and the app's own).
  - It can take longer than the call's deadline. Treat DEADLINE_EXCEEDED as "still going", then poll
    `GetSessionName` every 0.5 s (up to a minute) until the new session is open.
  - It writes into `<session_location>/<session_name>/`. Check that the folder doesn't exist first: never write
    over a session.
- **CloseSession** with `save_on_close: false` throws away changes (right for a throwaway read). Poll
  `GetSessionName` until it's empty.
- **No session open:** `GetTransportState` fails with "There is no open session". Nothing can be playing or
  recording then, so treat it as stopped.
- **Transport:** `current_setting` comes back as `TState_TransportStopped` (the enum also lists
  `TS_TransportStopped`). Compare the end of the name. Treat anything with Record, Prim or Cue in it, or an
  empty answer, as recording: refuse to change the session then.
- **GetTrackList** with `track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }]` returns every track,
  hidden ones included. `track_attributes.is_hidden` / `is_inactive` are `'TAState_None'` when off and **missing**
  on some tracks: count a track as hidden only when the attribute is present and isn't `TAState_None`.
  - `contains_clips` says whether a track has recordings: never delete such a track.
- **GetSessionPath** answers `{ session_path: { path } }` (the session file's folder). Use it to check that an open
  session is the one you made (a scratch folder) before closing it.
- **GetColorPalette** with `color_palette_target: 'CPTarget_Tracks'` gives the track colours. `SetTrackColor`
  takes an index into that list.
- **I/O for a new session:** `input_output_settings: 'IOSettings_Last'` uses
  `~/Library/Preferences/Avid/Pro Tools/Last Used.pio`. Copy the wanted I/O settings file there before CreateSession
  and put the original back afterwards, always (in a finally). `IOSettings_None` and `IOSettings_StereoMix` are the
  other choices.
- **Hide + make inactive** an unused template track: SetTrackHiddenState and SetTrackInactiveState with
  `enabled: true`. Making it active and shown again is the same with `false`.
- **Track names:** keep them to 31 characters, without control characters, and unique in the session (the
  planner does this before the preview), so the preview shows what Pro Tools will.
- **Reading a template without touching it:** create a session from it in a scratch folder, read, close without
  saving, delete the folder. Name the session so a leftover one is recognisable, and close only a session whose
  path is inside your scratch folder.
- **Speed (Apple silicon, 49-track template):**
  - CreateSession from a template: about 8 s;
  - CreateNewTracks + show/activate: about 2.4 s;
  - a batch of renames, colours, heights and markers: about 2 s;
  - SaveSession: under a second.

## Placing audio at an exact sample (learned December 2026, Pro Tools 25.12.1)

Putting a rendered clip (a repair, a print, a stem) onto an existing track at a given sample. What failed first,
and the way that works:

- **Import can't target an existing track.** `CId_Import` with `MD_NewTrack` makes one new track per file; with
  `ML_Spot` / samples the clip still lands at **sample 0** (the spot location was ignored). `MD_ClipList` only
  adds it to the clip list.
- **Import paths must be absolute.** A relative path imports nothing and reports no error.
- **Don't move clips with Cut → SelectTracksByName → SetTimelineSelection → Paste.** The paste went back onto the
  *source* track (at the right time), not the selected one. The timeline-selection readback only checks times,
  so it said "OK" while the target track stayed empty. Check the target track itself, not the times.
- **What works (tested):** `CId_Import` to a new track (a scratch track: delete it afterwards), then
  `CId_GetClipList` for the clip ids, then `CId_SpotClipsByID`. `CId_ImportAudioToClipList` should spare the
  scratch track, but it hasn't been tried yet.
  ```js
  // clip names are '<file name>.L' / '.R' for a stereo file; pass both ids for a stereo track
  await ptsl.call('CId_SpotClipsByID', { src_clips: [idL, idR], dst_track_name: 'MIX PRINT',
    dst_location_data: { location_type: 'SLType_Start', location_options: 'TOOptions_Samples',
      location: { location: '250201246', time_type: 'TLType_Samples' } } });
  ```
  The clip list is in `clip_list` (not `clips`), paged with `pagination_request: { limit: 50, offset }`.
- **Check what a track holds:** set the timeline selection to 0–0, run `CId_SelectAllClipsOnTrack`, then read
  `CId_GetTimelineSelection`. It answers the span from the track's first clip to its last, and 0–0 when the track
  is empty. `GetTrackPlaylists` works, but `GetPlaylistElements` (per-clip positions) needs the private API.
  `track_attributes.contains_clips` stayed true on tracks that had been emptied, so it can't tell you a track is
  empty.
- **Delete scratch tracks:** `CId_DeleteTracks { track_names }` works through this client. The Python `py-ptsl`
  package has no operation class for it, nor for GetTrackPlaylists. Use the Node client for those.
- **Markers on a track:** `CId_CreateMemoryLocation` with `location: 'MLC_Track'`, `track_name`,
  `time_properties: 'TP_Selection'` (start and end), `reference: 'MLR_Absolute'` and `comments`. `memory_number`
  must be unused **and** below Pro Tools' limit. `max(existing) + 1` failed when the session already had a marker
  numbered 32000. Pick the lowest free number above the user's own.
- **No session open** is an answer, not a failure: `GetTransportState` fails with `PT_NoOpenedSession`. Pro Tools
  is running and nothing can play or record, so treat it as stopped.
- **Making a bus inactive to A/B a plug-in removes that bus's sound.** That's fine for a CPU or stability test,
  but never print or rebuild a mix that way (see [audio/gap-rebuild](../../audio/gap-rebuild)).

## A/B stress test: "did this plug-in cause it?"

Run the same session twice: block A with the suspect running, block B with its track or bus made inactive
(`SetTrackInactiveState`). Use blocks of 20–30 min each, A B A B. Each block plays the same takes back from the
same sample while recording one track, which keeps the disk and engine as busy as on the day.
- Log once a minute: transport state (stop the run if it leaves recording), the DAW's CPU (`ps -o %cpu`), the
  size of the newest recorded file, and whatever the failure left behind on the day (for example, network or
  driver events).
- Work on an APFS clone of the session folder (`cp -c`), never on the original.
- Afterwards, scan the new recordings ([audio/gap-rebuild](../../audio/gap-rebuild) `dropout_scan.py`) and
  compare the counts per block.
- Before blaming the plug-in, check the **history**: did the failure happen on days the plug-in wasn't loaded,
  or before the session was even open? That settled more than the stress test did.
