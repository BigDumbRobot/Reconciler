# Reconcile: plan and user decisions

*Handed over Dec 20, 2026 from the session that wrote the engine.*

## What it is
A Mac app that compares **master** recordings (a Pro Tools session's Audio Files) with a **backup**. The backup can be any other folder: a console SD card, another recorder, poly WAVs.

- **One line per master file.**
- **Bar 1, the verification scan:** a % bar, then a green check in a circle if the file is clean.
- **Master errors:** red text on the line, with the reasons, and a red **Reconcile** button.
- **Backup-only errors:** orange text and an orange button, which asks "Repair the backup recording?".
- **Bar 2, Reconcile:** fills the master's gaps from the backup and verifies again. One combined %, retried on error. If it can't be fixed, the whole line turns pale red with "Unable to reconcile" in red.
- **Reconciling while scans run** is allowed.
- **When verification ends:** a pop-up gives the summary, with OK and Reconcile All.
- **After reconciling:** a pop-up asks "Reconcile complete. Import the corrected sections into your Pro Tools session?" (Yes / No). Yes uses PTSL to spot only the corrected sections onto the existing tracks, with 15 s handles.
- **Look:** the same style as the studio's other tools.

## User decisions
- **Master:** Pro Tools is the master. The backup can be any folder, paired by content, not by file name.
- **Repairs:** written as new clip files. The originals are never touched.
- **App:** its own Electron app (kit `macos/electron-shell`).
- **Orange button:** asks whether to repair the backup.
- **Import destination (Dec 20):** before importing, ask: the corrected audio **on new tracks** ("<track> Reconciled"), or **Match tracks**, which works like Setup Sheets' Import / Match: the chosen track, else the same name, else the closest name (likeness ≥ 0.6, same rules as Setup Sheets' planner), else a new track. A preview table shows each match and lets the user change any row's "Into".
- **Silent recordings (Dec 20):** after verification, list every silent recording (nothing above −70 dBFS) by name and take, each ticked, with **Delete** and **Do Nothing**. Delete moves the ticked files to the Trash, never deleting outright, and only whole files whose every channel is silent. It's refused while Pro Tools has this session open, because the clips would go offline. This is the one exception to "originals are never touched", at the user's request.
- **Wrong-folder guard:** if fewer than 30 % of master tracks are found in the backup, ask: Choose another backup / Continue anyway.
- **Commits:** no AI attribution.
- **UI:** readable, with big solid buttons and primary text of at least 14 pt.

## Done
- **Engine:** `engine/` (build: `cc -O2 engine/engine.c engine/wav.c -lm -o engine/reconcile-engine`). Commands and formats are at the top of `engine.c`. Test: `python3 -I test/engine_test.py`, clean under ASan/UBSan.
- **Pairing:** a hint, then the family (other tracks of the take), then an FFT envelope correlation, then a sample-exact match. It follows backup skips (re-syncs within ±15 s).
- **Faults found:** master_silence, master_held, master_concealed (red, repaired from the backup); master_differs (reported, not repaired: either side could be wrong); backup_silence, backup_held, backup_missing, backup_skip (orange); master_skip (can't be patched in place).

## Built (Dec 20, second session)
- **`service/`**: `main.mjs` (HTTP, token, SSE, API), `scan.mjs` (index, envelope cache, 30 % preflight, takes in session order with hints, reconcile and backup repair), `import.mjs` (PTSL import: new tracks or matched), `web/` (the page and every pop-up).
- **Stereo:** reconciling one side of a stereo recording also writes the other side over the same stretch (an exact master copy where that side is clean), so Pro Tools places both together.
- **Import:** to the clip list, then spotted at each clip's session sample, with a marker on the track. It falls back to scratch tracks only if Pro Tools doesn't list the clips. It's refused unless Pro Tools is confirmed stopped before every change and the open session is the one checked. Avid's schema is read from the installed Pro Tools at first import, never shipped.
- **Mac app:** `desktop/` (CONFIG, native folder picker preload, build compiles the engine). Build: `cd desktop && node build.mjs`.
- **Tests:** `npm test` (engine + `test/service_test.mjs`: the fixture through the real API with a stand-in Pro Tools, both import modes, refusals).

## Next
- **Silent recordings with the session open:** clear their clips from the clip list, delete the files, then delete their tracks (Pro Tools' scripting deletes tracks; clearing clips needs its own Clear command).
- **Faster first read:** read a slow card once, then everything from the copy (built: the slow-drive prompt).

## First real session (Dec 20)
- **Session:** 21 takes, 448 recordings, checked against a console's SD card (30 files, 2.2 GB each).
- **Card faults:** drops in exact multiples of 87,040 samples (one of 261,120 samples mid-take), and single channels that fall 512 samples behind for a few seconds, then catch up.
- **Master faults:** short digital silences on several mics at once (32 samples on 6 mics in one take, 60 samples on 4 in another), filled from the card and checked.
- **Lessons:** judge quiet audio too; re-find the place every 100 ms; start from the place that holds at sample 0; repair only plain silence or stuck values on a sample-exact lock; read every page of Pro Tools' clip list.
