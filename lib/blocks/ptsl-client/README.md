# PTSL client: script Pro Tools from Node

PTSL (Pro Tools Scripting Library) is how outside apps control Pro Tools: track lists and track state (mute, solo,
record arm, input monitor, selection, colour, height), session info, transport, memory locations, editing, import,
export and bounce. This block is a complete client with no Avid SDK install:
- **Avid's own schema.** `extract-schema.mjs` reads the PTSL descriptor that Pro Tools ships inside
  `libPTSL.dylib`, so command numbers and request fields always match the installed version. Pro Tools 25.12.1
  has 160 commands.
- **`client.mjs`:** connects, registers, and sends any command with a JSON body. A refusal comes back as
  `PtslError` with Pro Tools' own message.
- **Batch jobs:** `call(cid, body, { batch: { id, progress } })` runs a command inside a `CreateBatchJob`. Pro Tools
  then shows one progress window for all of it, instead of redrawing after every change.
- **[PTSL-NOTES.md](PTSL-NOTES.md):** all 160 commands by area, what PTSL can't do (inputs, sends, inserts), batch
  jobs, how CreateSession, track attributes and the transport really behave, placing clips at an exact sample (and why Cut/Paste can't be trusted for it), markers on a track, and A/B plug-in stress tests.
- **`fake-pro-tools.mjs`:** a stand-in PTSL server with the same gRPC method and envelope, plus a few tracks and a
  transport. Your tests then never touch a real session.

**Use it for:** Stream Deck / Companion control of Pro Tools, session reports, batch jobs, a control surface's
"PTSL side" (with [daw/mackie-control](../mackie-control) for faders and pans, which PTSL can't do live).

```sh
node extract-schema.mjs                     # once per Pro Tools version -> schema/ptsl-25.12.1.133.json + .desc
node extract-schema.mjs "/Applications/Pro Tools Developer.app" ./schema
```

```js
import { PtslClient, PtslError, loadSchema, requestFields } from './client.mjs';
const schema = loadSchema('./schema');                 // newest version in the folder
const ptsl = await PtslClient.open({ schema, company: 'My Company', app: 'My App' });   // waits for Pro Tools to be ready

const { track_list } = await ptsl.call('CId_GetTrackList', { track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }] });
await ptsl.call('CId_SetTrackMuteState', { track_ids: [track_list[2].id], enabled: true });
const { current_setting } = await ptsl.call('CId_GetTransportState');     // 'TS_TransportStopped', 'TS_TransportRecording', ...
requestFields(schema, 'CId_SetTrackHeight');           // [{ name: 'track_names', ... }, { name: 'track_ids', ... }, { name: 'height', ... }]

try { await ptsl.call('CId_CloseSession', { save_on_close: true }); }
catch (e) { if (e instanceof PtslError) console.log(e.message); }    // "Pro Tools refused CId_CloseSession: ..."
```

Tests, with no Pro Tools needed after the schema is extracted:

```js
import { startFakeProTools } from './fake-pro-tools.mjs';
const pt = await startFakeProTools(schema, { handlers: { GetSessionName: () => ({ session_name: 'Test' }) } });
const ptsl = await PtslClient.open({ schema, address: pt.address });
// pt.state.calls: every command received, with its body
```

## How PTSL works

| | |
|---|---|
| Address | `localhost:31416`, plain gRPC (no TLS), only while Pro Tools runs |
| Method | `/ptsl.PTSL/SendGrpcRequest`: one request, one response |
| Request | `{ header: { command, session_id, version, version_minor, version_revision }, request_body_json }` |
| Response | `{ header: { command, status }, response_body_json, response_error_json }`; status 3 = Completed, 4 = Failed |
| Handshake | `HostReadyCheck` until `is_host_ready`, `GetPTSLVersion`, then `RegisterConnection` gives the `session_id` every later call carries |
| Bodies | JSON with the proto field names (`track_ids`, `enabled`); enums as their names (`'TLFilter_All'`, `'THeight_Large'`) |
| Events | `SubscribeToEvents` (track mute / solo / record / input / name, session open / close), then `PollEvents` |

## Needs

`@grpc/grpc-js` and `protobufjs` (npm). Pro Tools installed, to extract the schema; Node 20+.

## Good to know

- **Send a version with every request, the first one included.** Pro Tools refuses requests without a client
  version (`SDK_VersionMismatch`), even `HostReadyCheck`. The client starts with the installed Pro Tools'
  version (25.12.x → 2025.12.0), then uses the host's own. The stand-in refuses version-less requests the same way.
- **Transport names come back with the long prefix.** Pro Tools 25.12 answers `TState_TransportStopped`; the
  enum also lists `TS_TransportStopped`, with the same number. Compare by suffix, or accept both.
- **Every command is listed twice.** The `CommandId` enum has each one as `CId_X` and as `X` with the same number.
  `extract-schema.mjs` keeps one per number. Counting enum names gives 277 instead of 160.
- **Prefer track ids over names.** Many-track commands take `track_ids` and `track_names`; ids survive renames.
  `SelectTracksByName` takes names only.
- **Slow commands:** `CreateSession`, `OpenSession`, `SaveSessionAs` can outlast the default 5 s: pass
  `call(cid, body, { timeoutMs: 180000 })`, or wait for `GetSessionName` afterwards.
- **`CreateSession` needs `is_cloud_project: false`** (and `create_from_aaf: false`), or Pro Tools 25.12 refuses it.
- **I/O for a new session:** Pro Tools reads `~/Library/Preferences/Avid/Pro Tools/Last Used.pio` when it makes a
  session with `IOSettings_Last`, so copying a `.pio` there first (and back after) gives the session that I/O.
- **Session files (`.ptx`)** are XOR-scrambled: `ptx-strings.py` reads one and finds names in it (I/O paths, tracks),
  e.g. to check which I/O a new session got. An independent re-implementation of what ptformat documents.
- **Not live:** PTSL has no live fader, pan, send or plugin-parameter control. `SetTrackControlBreakpoints` writes
  automation; it doesn't move a fader now. Live control is through a surface protocol ([daw/mackie-control](../mackie-control)).
- **More:** batch jobs, CreateSession from a template, hidden / inactive attributes: [PTSL-NOTES.md](PTSL-NOTES.md).
- **No session open:** most commands fail with a `PtslError`; `HostReadyCheck` and `GetPTSLVersion` still answer.
- **Protect takes:** commands like `CloseSession`, `DeleteTracks`, `ClearUndoQueue` and session-format changes
  should be refused while `GetTransportState` says recording, or while the state is unknown. PTSL Translator's
  `BLOCKED_WHILE_RECORDING` list is a worked example.
- **Don't ship the schema:** the `.desc` and `.json` are Avid's descriptor from your Pro Tools install. Keep them
  out of public repos; extract them on each machine.
- From PTSL Translator (`~/PTSL-translator/src/ptsl/client.mjs`). The envelope is checked byte for byte against
  Avid's field numbers in `examples/daw-blocks-test.mjs`.
