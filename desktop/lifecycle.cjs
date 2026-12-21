'use strict';

const net = require('node:net');

// Owns the expected-stop state so Restart Service does not trigger crash recovery.
function createEngineLifecycle() {
  let child = null;
  let stopping = null;

  function attach(proc, onUnexpectedExit = () => {}) {
    child = proc;
    proc.once('exit', (code, signal) => {
      if (child === proc) child = null;
      if (stopping === proc) { stopping = null; return; }
      onUnexpectedExit(code, signal);
    });
    return proc;
  }

  function stop(graceMs = 3000) {
    const proc = child;
    if (!proc || proc.exitCode !== null) return Promise.resolve();
    stopping = proc;
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(fallbackTimer);
        if (stopping === proc) stopping = null;
        resolve();
      };
      proc.once('exit', finish);
      const killTimer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
      const fallbackTimer = setTimeout(finish, graceMs + 2000);
      proc.kill('SIGTERM');
    });
  }

  return { attach, stop, get child() { return child; } };
}

function portAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

function availablePort(host = '127.0.0.1') {
  const probe = net.createServer();
  return new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

module.exports = { createEngineLifecycle, portAvailable, availablePort };
