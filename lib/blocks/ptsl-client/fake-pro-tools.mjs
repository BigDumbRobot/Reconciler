// A stand-in for Pro Tools' PTSL server (same gRPC method, same envelope from Avid's descriptor), with
// a small session: tracks with mute/solo/arm/monitor/selection state and a transport. Used by the
// tests so nothing is ever sent to the real Pro Tools. Add handlers for the commands your code uses:
//   const pt = await startFakeProTools(schema, { handlers: { GetSessionName: () => ({ session_name: 'Test' }) } });
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const grpc = require('@grpc/grpc-js');
const protobuf = require('protobufjs');
const descriptor = require('protobufjs/ext/descriptor');

export async function startFakeProTools(schema, { tracks: names = ['Kick', 'Snare', 'Vocal', 'Piano', 'Bass', 'Guitar', 'Room L', 'Room R'], handlers: extra = {} } = {}) {
  const fdp = descriptor.FileDescriptorProto.decode(schema.desc);
  const root = protobuf.Root.fromDescriptor(descriptor.FileDescriptorSet.create({ file: [fdp] }));
  const Request = root.lookupType('ptsl.Request'), Response = root.lookupType('ptsl.Response');
  const CommandId = root.lookupEnum('ptsl.CommandId');
  const state = {
    transport: 'TS_TransportStopped', armed: false, calls: [], events: [],
    tracks: names.map((name, i) => ({ id: `id-${i + 1}`, name, index: i + 1, type: 'TT_Audio', color: '#808080',
      track_attributes: { is_hidden: 'TAState_None', is_selected: 'TAState_None', is_muted: false, is_soloed: false,
        is_record_enabled: false, is_input_monitoring_on: 'TAState_None' } })),
  };
  const byIdsOrNames = (b) => state.tracks.filter((t) => (b.track_ids ?? []).includes(t.id) || (b.track_names ?? []).includes(t.name));
  const flag = (attr, ev, tri = false) => (b) => {
    const hit = byIdsOrNames(b);
    if (!hit.length) throw { type: 'PT_InvalidParameter', message: 'No such track' };
    for (const t of hit) t.track_attributes[attr] = tri ? (b.enabled ? 'TAState_SetExplicitly' : 'TAState_None') : !!b.enabled;
    state.events.push(ev);
    return {};
  };
  const handlers = {
    HostReadyCheck: () => ({ is_host_ready: true }),
    GetPTSLVersion: () => ({ version: 2025, version_minor: 12, version_revision: 1 }),
    RegisterConnection: () => ({ session_id: 'fake-session' }),
    GetSessionName: () => ({ session_name: 'Fake Session' }),
    GetTrackList: () => ({ track_list: state.tracks, pagination_response: { total: state.tracks.length } }),
    GetTransportState: () => ({ current_setting: state.transport }),
    GetTransportArmed: () => ({ is_transport_armed: state.armed }),
    SubscribeToEvents: () => ({}),
    PollEvents: () => ({ event: state.events.length ? { event_id: state.events.shift(), event_data_json: '{}' } : { event_id: 'EId_Unknown' } }),
    SetTrackMuteState: flag('is_muted', 'EId_TrackMuteStateChanged'),
    SetTrackSoloState: flag('is_soloed', 'EId_TrackSoloStateChanged'),
    SetTrackRecordEnableState: flag('is_record_enabled', 'EId_TrackRecordEnabledStateChanged'),
    SetTrackInputMonitorState: flag('is_input_monitoring_on', 'EId_TrackInputMonitorStateChanged', true),
    SelectTracksByName: (b) => { for (const t of state.tracks) { const hit = b.track_names.includes(t.name);
      if (b.selection_mode === 'SM_Replace') t.track_attributes.is_selected = hit ? 'TAState_SetExplicitly' : 'TAState_None';
      else if (hit) t.track_attributes.is_selected = b.selection_mode === 'SM_Subtract' ? 'TAState_None' : 'TAState_SetExplicitly'; } return {}; },
    RenameTargetTrack: (b) => { const t = state.tracks.find((x) => x.id === b.track_id); t.name = b.new_name; state.events.push('EId_TrackNameChanged'); return {}; },
    TogglePlayState: () => { state.transport = state.transport === 'TS_TransportStopped' ? 'TS_TransportPlaying' : 'TS_TransportStopped'; return {}; },
    CloseSession: () => ({}),
  };
  Object.assign(handlers, extra);
  const server = new grpc.Server();
  server.register('/ptsl.PTSL/SendGrpcRequest', (call, cb) => {
    const req = Request.toObject(Request.decode(call.request), { enums: String });
    // command 0 (CreateSession) is proto3's default: protobufjs 8 leaves it out, so read a missing one as 0
    const cmd = String(req.header.command ?? CommandId.valuesById[0]).replace(/^CId_/, '');
    const body = req.request_body_json ? JSON.parse(req.request_body_json) : {};
    // batch: the batch job a request belongs to ({ id, progress }), as Pro Tools reads it from the header
    let batch = null;
    try { batch = req.header.versioned_request_header_json ? JSON.parse(req.header.versioned_request_header_json).batch_job_header || null : null; } catch { /* not JSON */ }
    state.calls.push({ cmd, body, session: req.header.session_id, batch });
    let res;
    try {
      // Like Pro Tools: every request must carry the client's PTSL version.
      if (!req.header.version) throw { type: 'SDK_VersionMismatch', message: 'The client and host interface versions are incompatible.' };
      const h = handlers[cmd];
      if (!h) throw { type: 'PT_UnknownCommand', message: `fake Pro Tools doesn't do ${cmd}` };
      res = { header: { command: CommandId.values[`CId_${cmd}`], status: 3 }, response_body_json: JSON.stringify(h(body)) };
    } catch (e) {
      res = { header: { command: CommandId.values[`CId_${cmd}`], status: 4 },
              response_error_json: JSON.stringify({ errors: [{ command_error_type: e.type, command_error_message: e.message }] }) };
    }
    cb(null, Buffer.from(Response.encode(Response.fromObject(res)).finish()));
  }, (b) => b, (b) => b, 'unary');
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => e ? reject(e) : resolve(p)));
  return { address: `127.0.0.1:${port}`, state, close: () => new Promise((r) => server.tryShutdown(r)) };
}
