// Drives: how fast the backup's drive reads, which drive is fastest for a copy, and a plain full-speed copy.
//
//   const r = await readSpeed(file)                       → MB/s (uncached, from the file's middle)
//   const list = await copyTargets({ exclude: backupPath, need: bytes, home })   fastest first
//   await copyFile(src, dst, { onBytes, signal })
//
// While Pro Tools runs, nothing is written to test a drive: drives are ranked by what macOS says about them
// (internal, Thunderbolt, USB; solid state or not), and copies run at background priority.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ptRunning, runEngine } from './engine.mjs';

export const SLOW_MBPS = 150;            // below this, the backup's drive is called slow and a copy is offered

export const proToolsRunning = ptRunning;

export async function readSpeed(file, mb = 64) {
  if (process.env.RECONCILE_FAKE_READ_MBPS) return Number(process.env.RECONCILE_FAKE_READ_MBPS);
  const r = await runEngine(['rspeed', file, String(mb)]);
  return r.lines.at(-1)?.mbps ?? 0;
}

const devOf = (p) => { try { return fs.statSync(p).dev; } catch { return null; } };

function diskInfo(mount) {
  return new Promise((resolve) => execFile('/usr/sbin/diskutil', ['info', mount], { timeout: 5000 }, (e, out) => {
    const get = (k) => (new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm').exec(out || '') ?? [])[1]?.trim() ?? '';
    resolve({ protocol: get('Protocol'), internal: /Internal/.test(get('Device Location')), solid: /Yes/.test(get('Solid State')), readOnly: /Yes/.test(get('Volume Read-Only')) });
  }));
}
// what macOS says, as a rough speed (used while Pro Tools runs, and as a tiebreak)
function guessMbps(d) {
  if (d.internal && d.solid) return 2000;
  if (/Thunderbolt|PCI/i.test(d.protocol)) return d.solid ? 1500 : 200;
  if (/USB/i.test(d.protocol)) return d.solid ? 400 : 120;
  return d.solid ? 300 : 100;
}

/**
 * Drives a copy could go to, fastest first: this Mac's own disk (the app's data folder) and every other mounted drive
 * that is writable, isn't the backup's own drive and has room for `need` bytes plus 5 GB.
 * Each: { name, mount, dir (where the copy goes), free, mbps, measured }.
 */
export async function copyTargets({ exclude, need, home }) {
  const bdev = devOf(exclude), out = [];
  const seen = new Set();
  const add = async (name, mount, dir) => {
    const dev = devOf(mount);
    if (dev === null || dev === bdev || seen.has(dev)) return;
    seen.add(dev);
    let free = 0; try { const st = fs.statfsSync(mount); free = st.bavail * st.bsize; } catch { return; }
    if (free < need + 5e9) return;
    try { fs.accessSync(mount === '/' ? home : mount, fs.constants.W_OK); } catch { return; }
    const info = await diskInfo(mount);
    if (info.readOnly) return;
    out.push({ name, mount, dir, free, info, mbps: guessMbps(info), measured: false });
  };
  await add('This Mac', '/', path.join(home, 'cache', 'copies'));
  for (const v of (() => { try { return fs.readdirSync('/Volumes'); } catch { return []; } })()) {
    if (v.startsWith('.') || v === 'Recovery') continue;
    const mount = path.join('/Volumes', v);
    try { if (fs.realpathSync(mount) === '/') continue; } catch { continue; }
    await add(v, mount, path.join(mount, 'Reconciler Copies'));
  }
  if (process.env.RECONCILE_FAKE_TARGETS) return JSON.parse(process.env.RECONCILE_FAKE_TARGETS);
  if (!proToolsRunning()) {
    for (const t of out) {
      const dir = t.mount === '/' ? home : t.mount;
      const r = await runEngine(['wspeed', dir, '256']);
      if (r.lines.at(-1)?.ok) { t.mbps = r.lines.at(-1).mbps; t.measured = true; }
    }
  }
  return out.sort((a, b) => b.mbps - a.mbps);
}

/** A plain copy (macOS copyfile through cp), written as .part then renamed. Background priority while Pro Tools runs. */
export function copyFile(src, dst, { onBytes = () => {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const part = `${dst}.part`;
    try { fs.rmSync(part, { force: true }); } catch {}
    const args = ['/bin/cp', src, part];
    const child = proToolsRunning() ? spawn('/usr/sbin/taskpolicy', ['-b', ...args]) : spawn(args[0], args.slice(1));
    const poll = setInterval(() => { try { onBytes(fs.statSync(part).size); } catch {} }, 400);
    const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    let err = ''; child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearInterval(poll); reject(e); });
    child.on('close', (code) => {
      clearInterval(poll); signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) { try { fs.rmSync(part, { force: true }); } catch {} return resolve(false); }
      if (code !== 0) { try { fs.rmSync(part, { force: true }); } catch {} return reject(new Error(err.trim() || `copy failed (${code})`)); }
      fs.renameSync(part, dst); resolve(true);
    });
  });
}
