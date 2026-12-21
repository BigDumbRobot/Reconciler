// Runs reconcile-engine (engine/engine.c) as a child process at background priority and hands its JSON lines back.
//
//   const { code, lines } = await runEngine(['probe', file], { onLine: (o) => ..., signal });
//   await runEngine(['take'], { stdin: jobText, onLine });
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ENGINE = process.env.RECONCILE_ENGINE || path.join(HERE, '..', 'engine', 'reconcile-engine');

export function engineReady() { return existsSync(ENGINE); }

/** Any Pro Tools: the release, Developer, or another edition ("Pro Tools*.app/Contents/MacOS/..."). */
export const PRO_TOOLS_PROCESS = 'Pro Tools[^/]*\\.app/Contents/MacOS/';
let ptAt = 0, pt = false;
/** Pro Tools is running (checked at most every 3 s). */
export function ptRunning() {
  if (process.env.RECONCILE_PRO_TOOLS_RUNNING) return process.env.RECONCILE_PRO_TOOLS_RUNNING === '1';
  if (Date.now() - ptAt > 3000) { ptAt = Date.now(); try { execFileSync('/usr/bin/pgrep', ['-f', PRO_TOOLS_PROCESS], { stdio: 'ignore' }); pt = true; } catch { pt = false; } }
  return pt;
}

/** Resolves { code, lines } (every JSON line, also passed to onLine as it arrives). Rejects only if it can't start. */
export function runEngine(args, { stdin = null, onLine = () => {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ code: null, lines: [], aborted: true });
    // kind to the computer: low priority; while Pro Tools runs, background (CPU and disk), so its audio comes first
    const bg = ptRunning();
    const child = bg ? spawn('/usr/sbin/taskpolicy', ['-b', ENGINE, ...args], { stdio: ['pipe', 'pipe', 'pipe'] }) : spawn(ENGINE, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    try { os.setPriority(child.pid, bg ? 20 : 10); } catch {}
    const lines = []; let buf = '', err = '';
    const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; ) {
        const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!l) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        lines.push(o);
        try { onLine(o); } catch (e) { console.error('engine line handler:', e); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e); });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, lines, stderr: err, aborted: !!signal?.aborted });
    });
    child.stdin.on('error', () => {});
    if (stdin !== null) child.stdin.end(stdin); else child.stdin.end();
  });
}
