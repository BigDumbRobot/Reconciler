// ptsl-client: talk to Pro Tools through PTSL (Pro Tools Scripting Library). PTSL is one gRPC method
// (ptsl.PTSL/SendGrpcRequest) whose envelope carries a command id and a JSON body. The envelope is encoded with
// Avid's own descriptor, read from the installed Pro Tools (extract-schema.mjs), so command numbers and field
// numbers are never guessed.
//
//   import { PtslClient, loadSchema } from './client.mjs';
//   const ptsl = await PtslClient.open({ schema: loadSchema('./schema'), company: 'My Company', app: 'My App' });
//   const { track_list } = await ptsl.call('CId_GetTrackList', { track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }] });
//   await ptsl.call('CId_SetTrackMuteState', { track_ids: [track_list[0].id], enabled: true });
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const grpc = require('@grpc/grpc-js');
const protobuf = require('protobufjs');
const descriptor = require('protobufjs/ext/descriptor');

export const DEFAULT_ADDRESS = 'localhost:31416';
const METHOD = '/ptsl.PTSL/SendGrpcRequest';

export class PtslError extends Error {
  constructor(command, status, body) {
    super(`Pro Tools refused ${command}: ${PtslError.reason(body) ?? `status ${status}`}`);
    this.command = command; this.status = status; this.body = body;
  }
  // PTSL errors are JSON: {"errors":[{"command_error_type":..., "command_error_message":...}]}
  static reason(body) {
    try {
      const e = JSON.parse(body);
      const list = e.errors ?? (Array.isArray(e) ? e : [e]);
      return list.map((x) => x.command_error_message || x.command_error_type).filter(Boolean).join('; ') || null;
    } catch { return body || null; }
  }
}

/** Builds envelope codecs from a raw PTSL.proto descriptor (Buffer). */
export function envelope(descBytes) {
  const fdp = descriptor.FileDescriptorProto.decode(descBytes);
  const root = protobuf.Root.fromDescriptor(descriptor.FileDescriptorSet.create({ file: [fdp] }));
  const Request = root.lookupType('ptsl.Request'), Response = root.lookupType('ptsl.Response');
  const CommandId = root.lookupEnum('ptsl.CommandId'), TaskStatus = root.lookupEnum('ptsl.TaskStatus');
  return {
    commandNumber(cid) {
      const n = CommandId.values[cid] ?? CommandId.values[`CId_${cid}`];
      if (n === undefined) throw new Error(`Unknown PTSL command ${cid}`);
      return n;
    },
    encode({ cid, sessionId, version, body, batch }) {
      const header = { command: this.commandNumber(cid) };
      if (sessionId) header.session_id = sessionId;
      // part of a batch job (CreateBatchJob): Pro Tools shows one progress window for all of it
      if (batch?.id) header.versioned_request_header_json = JSON.stringify({ batch_job_header: { id: batch.id, progress: Math.max(0, Math.min(100, Math.round(batch.progress ?? 0))) } });
      if (version) { header.version = version.major; header.version_minor = version.minor; header.version_revision = version.revision; }
      const msg = { header };
      if (body !== undefined && body !== null) msg.request_body_json = typeof body === 'string' ? body : JSON.stringify(body);
      return Buffer.from(Request.encode(Request.fromObject(msg)).finish());
    },
    decode(bytes) {
      const r = Response.toObject(Response.decode(bytes), { defaults: true, enums: Number });
      return { command: r.header?.command, status: r.header?.status ?? 0, statusName: TaskStatus.valuesById[r.header?.status ?? 0],
               body: r.response_body_json ?? '', error: r.response_error_json ?? '' };
    },
    completed: TaskStatus.values.TStatus_Completed ?? TaskStatus.values.Completed,
  };
}

/** PTSL version to announce for a schema extracted from Pro Tools 25.12.1.133: 2025.12.0. */
export function clientVersionFor(schema) {
  const [y, m] = String(schema?.proTools ?? schema?.version ?? '').split('.').map(Number);
  if (!y || !m) return { major: 2025, minor: 12, revision: 0 };
  return { major: y < 100 ? 2000 + y : y, minor: m, revision: 0 };
}

export class PtslClient {
  /**
   * @param {{ schema: { desc: Buffer }, address?: string, company?: string, app?: string, timeoutMs?: number, log?: (s: string) => void }} o
   */
  constructor(o) {
    this.env = envelope(o.schema.desc);
    this.address = o.address ?? DEFAULT_ADDRESS;
    this.company = o.company ?? 'Building Blocks';
    this.app = o.app ?? 'PTSL client';
    this.timeoutMs = o.timeoutMs ?? 5000;
    this.log = o.log ?? (() => {});
    this.sessionId = null;
    // Pro Tools refuses every request without a client version, the first one included
    // (SDK_VersionMismatch). Start from the installed Pro Tools' version (25.12.x -> 2025.12.0); after
    // GetPTSLVersion the host's own version is used.
    this.version = o.version ?? clientVersionFor(o.schema);
    this.client = new grpc.Client(this.address, grpc.credentials.createInsecure());
  }

  static async open(o) { const c = new PtslClient(o); await c.register(); return c; }

  /** HostReadyCheck until ready, read the version, then RegisterConnection (gives the session id). */
  async register({ waitMs = 15000 } = {}) {
    const until = Date.now() + waitMs;
    for (;;) {
      try { const r = await this.call('CId_HostReadyCheck'); if (r?.is_host_ready) break; }
      catch (e) { if (!(e instanceof PtslError) && Date.now() > until) throw e; }
      if (Date.now() > until) throw new Error('Pro Tools is not ready for scripting (is a session open and Pro Tools running?)');
      await new Promise((r) => setTimeout(r, 500));
    }
    const v = await this.call('CId_GetPTSLVersion');
    this.version = { major: v.version, minor: v.version_minor, revision: v.version_revision };
    const r = await this.call('CId_RegisterConnection', { company_name: this.company, application_name: this.app });
    this.sessionId = r.session_id;
    this.log(`PTSL ${this.version.major}.${this.version.minor}.${this.version.revision} registered`);
    return this;
  }

  /** Sends one command; resolves with the parsed response body (or {}), rejects with PtslError. */
  // opts.timeoutMs: for slow commands (CreateSession, OpenSession, SaveSessionAs can take a minute or more)
  // opts.batch: { id, progress } to run it inside a batch job (one Pro Tools progress window; see CreateBatchJob)
  call(cid, body, opts = {}) {
    let req;
    try { req = this.env.encode({ cid, sessionId: this.sessionId, version: this.version, body, batch: opts.batch }); }
    catch (e) { return Promise.reject(e); }   // unknown command or bad body: a rejection, like every other failure
    return new Promise((resolve, reject) => {
      this.client.makeUnaryRequest(METHOD, (b) => b, (b) => b, req, { deadline: Date.now() + (opts.timeoutMs ?? this.timeoutMs) }, (err, bytes) => {
        if (err) return reject(err);
        let r;
        try { r = this.env.decode(bytes); } catch (e) { return reject(e); }
        if (r.status !== this.env.completed) return reject(new PtslError(cid, r.statusName ?? r.status, r.error || r.body));
        try { resolve(r.body.trim() ? JSON.parse(r.body) : {}); } catch (e) { reject(e); }
      });
    });
  }

  close() { this.client.close(); }
}

const versionKey = (v) => v.split('.').map((n) => n.padStart(6, '0')).join('.');

/** Loads schema/ptsl-<version>.json + .desc written by extract-schema.mjs (newest unless one is named). */
export function loadSchema(dir, version) {
  const versions = readdirSync(dir).filter((f) => /^ptsl-.*\.desc$/.test(f)).map((f) => f.slice(5, -5));
  if (!versions.length) throw new Error(`No PTSL schema in ${dir}: run extract-schema.mjs with Pro Tools installed`);
  const v = version ?? versions.sort((a, b) => versionKey(b).localeCompare(versionKey(a)))[0];
  const json = JSON.parse(readFileSync(join(dir, `ptsl-${v}.json`), 'utf8'));
  return { version: v, desc: readFileSync(join(dir, `ptsl-${v}.desc`)), ...json };
}

/** A command's request fields ([] when it takes no body). */
export function requestFields(schema, cid) {
  const c = schema.commands.find((x) => x.cid === cid);
  return c?.request ? schema.messages[c.request] : [];
}
