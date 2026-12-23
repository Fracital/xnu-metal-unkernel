#!/usr/bin/env node
// Run the baked macOS ARM64 work/os-bundle/ (containing /Applications/RobloxStudio.app)
// natively on devbox via XNU-WASM (work/build/xnu.wasm + work/build/kwemu.wasm) with a
// pure in-memory 4 KiB COW overlay so work/os-bundle/ is never modified.
//
// Exposes a loopback HTTP JSON control and DataModel bridge on 127.0.0.1:8794:
//   GET  /health
//   GET  /status
//   POST /exec           { cmd, timeoutMs? }
//   POST /launch         { timeoutSec?, detach?, args?, env? }
//   GET  /datamodel/tree
//
// No fake apps, stubs, or synthetic DataModel responses: /datamodel/tree reports
// only a real guest DataModel bridge if reachable, otherwise HTTP 503 with the
// real guest state.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { PromptTail } from './prompt.mjs';
import { NetStack } from '../../work/vendor/net.mjs';
import { directBackend } from '../../work/vendor/net-node.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const STUDIO_BIN = '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio';
const STUDIO_PLUGINS = '/Applications/RobloxStudio.app/Contents/Plugins/Qt5';
const CONSOLE_MAX_BYTES = 2 * 1024 * 1024;
const SIGNAL_MAX_LINES = 80;
const CHUNK_CACHE_MAX = 256;

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const host = opt('--host', process.env.HOST || '127.0.0.1');
const port = Number(opt('--port', process.env.PORT || '8794'));
const bundleDir = path.resolve(opt('--bundle', path.join(ROOT, 'work/os-bundle')));
const kernelPath = path.resolve(opt('--kernel', path.join(ROOT, 'work/build/xnu.wasm')));
const kwemuPath = path.resolve(opt('--kwemu', path.join(ROOT, 'work/build/kwemu.wasm')));
const dramMiB = Number(opt('--dram', process.env.XNU_DRAM_MIB || '2048'));
const timeoutSec = Number(opt('--timeout', '0'));
const singleUser = hasFlag('--single-user');
const bootArgs = opt('--boot-args', singleUser ? '-s' : (process.env.XNU_BOOTARGS ?? ''));
const autoLaunch = hasFlag('--auto-launch');
const autoLaunchTimeoutSec = Number(opt('--launch-timeout', '25'));
const useNet = !hasFlag('--no-net');
const logPath = opt('--log', '');
const datamodelGuestPort = Number(opt('--datamodel-port', process.env.ROBLOX_DATAMODEL_PORT || '34872'));
const quietConsole = hasFlag('--quiet');

const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');

if (!fs.existsSync(manPath)) {
  console.error(`[mac-studio] missing manifest: ${manPath}`);
  process.exit(1);
}
if (!fs.existsSync(kernelPath) || !fs.existsSync(kwemuPath)) {
  console.error(`[mac-studio] missing wasm binaries: ${kernelPath}, ${kwemuPath}`);
  process.exit(1);
}

const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const chunkCache = new Map();
const diskStats = {
  reads: 0,
  writes: 0,
  chunkLoads: 0,
  cacheHits: 0,
  cacheMisses: 0,
  lastBlockRead: -1,
};

function readChunk(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = chunkCache.get(h);
  if (d) {
    diskStats.cacheHits++;
    // Refresh LRU order so hot multi-user launchd/WindowServer blocks stay resident.
    chunkCache.delete(h);
    chunkCache.set(h, d);
    return d;
  }
  diskStats.cacheMisses++;
  const chunkFile = path.join(chunksDir, `${h}.bin.br`);
  d = zlib.brotliDecompressSync(fs.readFileSync(chunkFile));
  diskStats.chunkLoads++;
  chunkCache.set(h, d);
  if (chunkCache.size > CHUNK_CACHE_MAX) {
    chunkCache.delete(chunkCache.keys().next().value);
  }
  return d;
}

// Pure in-memory 4 KiB COW overlay so work/os-bundle/ remains read-only on disk.
const over = new Map();
const rawDisk = {
  size: man.virtualSize,
  ro: false,
  read(u8, pos) {
    diskStats.reads++;
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      diskStats.lastBlockRead = b;
      const d = readChunk(b);
      if (!d) continue;
      const bs = b * cs;
      const s = Math.max(pos, bs);
      const e = Math.min(end, bs + d.length);
      u8.set(d.subarray(s - bs, e - bs), s - pos);
    }
    const b0 = Math.floor(pos / 4096);
    const b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      const o = over.get(blk);
      if (!o) continue;
      const os = blk * 4096;
      const s = Math.max(pos, os);
      const e = Math.min(end, os + 4096);
      u8.set(o.subarray(s - os, e - os), s - pos);
    }
    return u8.length;
  },
  write(u8, pos) {
    diskStats.writes++;
    const end = pos + u8.length;
    const b0 = Math.floor(pos / 4096);
    const b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      let o = over.get(blk);
      if (!o) {
        o = new Uint8Array(4096);
        rawDisk.read(o, blk * 4096);
        over.set(blk, o);
      }
      const os = blk * 4096;
      const s = Math.max(pos, os);
      const e = Math.min(end, os + 4096);
      o.set(u8.subarray(s - pos, e - pos), s - os);
    }
    return u8.length;
  },
};

const logFd = logPath ? fs.openSync(logPath, 'w') : null;
const startedAt = Date.now();
let bootStartedAt = 0;
let firstPromptAt = 0;
let lastPromptAt = 0;
let state = 'initializing';
let stopping = false;
let stopReason = '';
let exitCode = 0;
let kernelError = null;
let bootFinished = false;
let promptReady = false;
let consoleText = '';
let lineCarry = '';
let pendingBytes = [];
let execSeq = 0;
let activeExec = null;
const execQueue = [];
let lastLaunch = null;
let autoLaunchStarted = false;

const signalPatterns = {
  launchd: /\blaunchd\b/i,
  windowServer: /WindowServer|SkyLight|CoreGraphics|CGDisplay|XNUWasmDisplay/i,
  metal: /\bMetal\b|\bMTL[A-Z]|AGX|XNUWasmGPU|airwgsl|WebGPU/i,
  appkit: /AppKit|NSApplication|NSWindow|HIToolbox|Qt5|libqcocoa/i,
  dyld: /\bdyld\b|Library not loaded|Symbol not found|Image not found|mach-o/i,
  roblox: /RobloxStudio|DataModel|rbxl|Roblox/i,
  panic: /\bpanic\(|panic:|kernel panic|segmentation fault|Abort trap|Bus error|EXC_/i,
};
const signals = Object.fromEntries(
  Object.keys(signalPatterns).map((k) => [k, { count: 0, lines: [] }])
);

function recordLine(line) {
  const clean = line.replace(/\r/g, '');
  if (!clean.trim()) return;
  for (const [k, re] of Object.entries(signalPatterns)) {
    if (re.test(clean)) {
      const bucket = signals[k];
      bucket.count++;
      if (bucket.lines.length < SIGNAL_MAX_LINES) {
        bucket.lines.push({ tMs: Date.now() - startedAt, line: clean.slice(0, 512) });
      }
    }
  }
}

const tail = new PromptTail(process.env.XNU_PROMPT || '');

function checkActiveExecOutput() {
  if (!activeExec) return;
  const startMarker = `__HW_START_${activeExec.id}__`;
  const startLineRe = new RegExp(`(?:^|\\r?\\n)${startMarker}\\r?\\n`);
  const sm = startLineRe.exec(activeExec.buf);
  if (!sm) return;
  const bodyStart = sm.index + sm[0].length;
  const tailBuf = activeExec.buf.slice(bodyStart);
  const endRe = new RegExp(`(?:^|\\r?\\n)__HW_END_${activeExec.id}:(-?\\d+)__\\r?\\n`);
  const m = endRe.exec(tailBuf);
  if (!m) return;
  const body = tailBuf.slice(0, m.index).replace(/\r\n/g, '\n');
  const rc = Number(m[1]);
  const done = activeExec;
  activeExec = null;
  clearTimeout(done.timer);
  done.resolve({
    ok: rc === 0,
    rc,
    elapsedMs: Date.now() - done.startedAt,
    output: body,
  });
}

function appendConsole(s) {
  if (!s) return;
  if (!quietConsole) process.stdout.write(s);
  if (logFd !== null) fs.writeSync(logFd, s);
  tail.push(s);
  consoleText += s;
  if (consoleText.length > CONSOLE_MAX_BYTES) {
    consoleText = consoleText.slice(-CONSOLE_MAX_BYTES);
  }
  if (activeExec) {
    activeExec.buf += s;
    if (activeExec.buf.length > 2 * 1024 * 1024) {
      activeExec.buf = activeExec.buf.slice(-2 * 1024 * 1024);
    }
    checkActiveExecOutput();
  }
  lineCarry += s;
  const parts = lineCarry.split('\n');
  lineCarry = parts.pop() ?? '';
  for (const line of parts) recordLine(line);
  if (tail.has()) {
    const now = Date.now();
    if (!firstPromptAt) {
      firstPromptAt = now;
      if (state === 'booting') state = 'ready';
      printHost(`[mac-studio] console prompt ready at ${((now - bootStartedAt) / 1000).toFixed(1)}s\n`);
    }
    lastPromptAt = now;
    promptReady = true;
    pumpExecQueue();
    if (autoLaunch && !autoLaunchStarted) {
      autoLaunchStarted = true;
      void runLaunch({ timeoutSec: autoLaunchTimeoutSec }).then((res) => {
        printHost(`[mac-studio] auto-launch finished rc=${res.rc} elapsed=${res.elapsedMs}ms\n`);
      }).catch((err) => {
        printHost(`[mac-studio] auto-launch error: ${err?.message || err}\n`);
      });
    }
  }
}

function printHost(s) {
  process.stdout.write(s);
  if (logFd !== null) fs.writeSync(logFd, s);
}

function pumpExecQueue() {
  if (activeExec || pendingBytes.length || !promptReady || !execQueue.length || stopping) return;
  const item = execQueue.shift();
  const id = ++execSeq;
  const wrapped = `printf '\\n__HW_START_${id}__\\n'; ( ${item.cmd} ); __hw_rc=$?; printf '\\n__HW_END_${id}:%d__\\n' "$__hw_rc"\n`;
  activeExec = {
    id,
    cmd: item.cmd,
    startedAt: Date.now(),
    buf: '',
    resolve: item.resolve,
    reject: item.reject,
    timer: setTimeout(() => {
      if (!activeExec || activeExec.id !== id) return;
      const cur = activeExec;
      activeExec = null;
      const startMarker = `__HW_START_${id}__`;
      const startLineRe = new RegExp(`(?:^|\\r?\\n)${startMarker}\\r?\\n`);
      const sm = startLineRe.exec(cur.buf);
      const partial = (sm ? cur.buf.slice(sm.index + sm[0].length) : cur.buf).replace(/\r\n/g, '\n');
      cur.resolve({
        ok: false,
        rc: null,
        timedOut: true,
        elapsedMs: Date.now() - cur.startedAt,
        output: partial,
      });
      pumpExecQueue();
    }, item.timeoutMs),
  };
  activeExec.timer.unref?.();
  promptReady = false;
  tail.reset('');
  pendingBytes = [...Buffer.from(wrapped, 'utf8')];
}

function execGuest(cmd, timeoutMs = 30_000) {
  if (stopping) {
    return Promise.reject(new Error('server_stopping'));
  }
  if (!firstPromptAt) {
    return Promise.reject(new Error('console_not_ready'));
  }
  return new Promise((resolve, reject) => {
    execQueue.push({ cmd, timeoutMs, resolve, reject });
    pumpExecQueue();
  });
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function extractDiagnostics(output) {
  const lines = String(output || '').split('\n');
  const dyld = [];
  const metal = [];
  const windowServer = [];
  const appkit = [];
  const qt = [];
  const errors = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/dyld|Library not loaded|Symbol not found|Image not found/i.test(t)) dyld.push(t);
    if (/Metal|\bMTL|AGX|WebGPU|GPU|shader/i.test(t)) metal.push(t);
    if (/WindowServer|SkyLight|CoreGraphics|CGDisplay|display|CGS/i.test(t)) windowServer.push(t);
    if (/AppKit|NSApplication|NSWindow|HIToolbox|cocoa/i.test(t)) appkit.push(t);
    if (/\bQt|qpa|plugin/i.test(t)) qt.push(t);
    if (/error|failed|fatal|abort|panic|segfault|missing|cannot|denied|killed|alarm/i.test(t)) errors.push(t);
  }
  return {
    dyld: dyld.slice(0, 60),
    metal: metal.slice(0, 60),
    windowServer: windowServer.slice(0, 60),
    appkit: appkit.slice(0, 60),
    qt: qt.slice(0, 60),
    errors: errors.slice(0, 80),
  };
}

async function runLaunch({ timeoutSec: launchTimeout = 25, detach = false, args = [], env = {} } = {}) {
  const clampedTimeout = Math.max(1, Math.min(300, Number(launchTimeout) || 25));
  const envPairs = [
    `QT_PLUGIN_PATH=${STUDIO_PLUGINS}`,
    ...Object.entries(env || {}).map(([k, v]) => `${k}=${shQuote(v)}`),
  ].join(' ');
  const argStr = Array.isArray(args) ? args.map(shQuote).join(' ') : '';
  const cmd = detach
    ? `ls -lh ${shQuote(STUDIO_BIN)} && ( ${envPairs} ${shQuote(STUDIO_BIN)} ${argStr} > /tmp/roblox-studio.log 2>&1 & echo LAUNCHED_PID=$!; sleep 2; ps -p $! -o pid,stat,comm 2>/dev/null || true; head -n 80 /tmp/roblox-studio.log 2>/dev/null || true )`
    : `ls -lh ${shQuote(STUDIO_BIN)} && ${envPairs} /usr/bin/perl -e 'alarm ${clampedTimeout}; exec @ARGV' ${shQuote(STUDIO_BIN)} ${argStr} > /tmp/roblox-studio.log 2>&1; __rs_rc=$?; echo STUDIO_EXIT_RC=$__rs_rc; wc -l /tmp/roblox-studio.log 2>/dev/null || true; cat /tmp/roblox-studio.log 2>/dev/null | head -n 200; echo ---STUDIO_LOG_TAIL---; cat /tmp/roblox-studio.log 2>/dev/null | tail -n 120; exit $__rs_rc`;
  const res = await execGuest(cmd, (clampedTimeout + 20) * 1000);
  const rcMatch = /STUDIO_EXIT_RC=(\d+)/.exec(res.output);
  const pidMatch = /LAUNCHED_PID=(\d+)/.exec(res.output);
  const launch = {
    ok: res.ok,
    binary: STUDIO_BIN,
    detach: Boolean(detach),
    timeoutSec: clampedTimeout,
    rc: rcMatch ? Number(rcMatch[1]) : res.rc,
    timedOut: Boolean(res.timedOut),
    pid: pidMatch ? Number(pidMatch[1]) : null,
    elapsedMs: res.elapsedMs,
    diagnostics: extractDiagnostics(res.output),
    output: res.output.slice(0, 64 * 1024),
    at: new Date().toISOString(),
  };
  lastLaunch = launch;
  return launch;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2) + '\n';
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 1024 * 1024) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function signalSummary() {
  const out = {};
  for (const [k, v] of Object.entries(signals)) {
    out[k] = { count: v.count, lastLines: v.lines.slice(-10) };
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'xnu-mac-studio-native',
      pid: process.pid,
      host,
      port,
      state,
      uptimeMs: Date.now() - startedAt,
      bootMs: bootStartedAt ? (firstPromptAt ? firstPromptAt - bootStartedAt : Date.now() - bootStartedAt) : 0,
      promptReady: Boolean(firstPromptAt),
      osBundleId: man.id || path.basename(bundleDir),
      dirty4k: over.size,
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    sendJson(res, 200, {
      ok: true,
      state,
      stopReason: stopReason || null,
      kernelError,
      pid: process.pid,
      host,
      port,
      bootArgs,
      dramMiB,
      uptimeMs: Date.now() - startedAt,
      bootMs: bootStartedAt ? (firstPromptAt ? firstPromptAt - bootStartedAt : Date.now() - bootStartedAt) : 0,
      promptReady: Boolean(firstPromptAt),
      lastPromptAt: lastPromptAt ? new Date(lastPromptAt).toISOString() : null,
      queueLength: execQueue.length,
      execInFlight: Boolean(activeExec),
      disk: {
        bundleDir,
        manifestId: man.id,
        virtualSize: man.virtualSize,
        chunkSize: man.chunkSize,
        uniqueChunks: man.uniqueChunks,
        hotBlocks: Array.isArray(man.hotBlocks) ? man.hotBlocks.length : 0,
        cacheEntries: chunkCache.size,
        dirty4k: over.size,
        dirtyMiB: Number(((over.size * 4096) / 1048576).toFixed(2)),
        ...diskStats,
      },
      net: net ? net.stats : null,
      studio: {
        binary: STUDIO_BIN,
        lastLaunch,
      },
      signals: signalSummary(),
      consoleTail: consoleText.slice(-8192),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/exec') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
      return;
    }
    const cmd = typeof body.cmd === 'string' ? body.cmd.trim() : '';
    if (!cmd) {
      sendJson(res, 400, { ok: false, error: 'missing_cmd' });
      return;
    }
    if (!firstPromptAt) {
      sendJson(res, 503, {
        ok: false,
        error: 'console_not_ready',
        state,
        bootMs: bootStartedAt ? Date.now() - bootStartedAt : 0,
        dirty4k: over.size,
        consoleTail: consoleText.slice(-2048),
      });
      return;
    }
    const timeoutMs = Math.max(1000, Math.min(300_000, Number(body.timeoutMs) || 30_000));
    try {
      const result = await execGuest(cmd, timeoutMs);
      sendJson(res, result.ok ? 200 : 500, { ...result, cmd });
    } catch (e) {
      sendJson(res, 503, { ok: false, error: e.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/launch') {
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
      return;
    }
    if (!firstPromptAt) {
      sendJson(res, 503, {
        ok: false,
        error: 'console_not_ready',
        state,
        bootMs: bootStartedAt ? Date.now() - bootStartedAt : 0,
        consoleTail: consoleText.slice(-2048),
      });
      return;
    }
    try {
      const launch = await runLaunch({
        timeoutSec: body.timeoutSec ?? 25,
        detach: Boolean(body.detach),
        args: body.args ?? [],
        env: body.env ?? {},
      });
      sendJson(res, launch.ok ? 200 : 502, launch);
    } catch (e) {
      sendJson(res, 503, { ok: false, error: e.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/datamodel/tree') {
    if (!firstPromptAt) {
      sendJson(res, 503, {
        ok: false,
        real: true,
        source: 'guest-datamodel-bridge',
        error: 'guest_console_not_ready',
        state,
        bootMs: bootStartedAt ? Date.now() - bootStartedAt : 0,
      });
      return;
    }
    try {
      // Probe only a real running RobloxStudio process and its guest HTTP bridge port.
      const probeCmd =
        `ps -ax -o pid,comm | grep -i RobloxStudio | grep -v grep || echo NO_STUDIO_PROC; ` +
        `curl -sS --max-time 3 http://127.0.0.1:${datamodelGuestPort}/datamodel/tree 2>/dev/null || echo NO_DATAMODEL_BRIDGE`;
      const probe = await execGuest(probeCmd, 12_000);
      const out = probe.output || '';
      const hasProc = !out.includes('NO_STUDIO_PROC') && /RobloxStudio/i.test(out);
      const bridgeIdx = out.indexOf('{');
      if (!out.includes('NO_DATAMODEL_BRIDGE') && bridgeIdx >= 0) {
        try {
          const parsed = JSON.parse(out.slice(bridgeIdx).trim());
          sendJson(res, 200, { ok: true, real: true, source: `guest:127.0.0.1:${datamodelGuestPort}`, tree: parsed });
          return;
        } catch {
          // Fall through to honest error if payload was not valid JSON.
        }
      }
      sendJson(res, 503, {
        ok: false,
        real: true,
        source: `guest:127.0.0.1:${datamodelGuestPort}`,
        studioRunning: hasProc,
        error: hasProc ? 'studio_running_no_datamodel_bridge' : 'studio_not_running',
        lastLaunchRc: lastLaunch?.rc ?? null,
        lastLaunchErrors: lastLaunch?.diagnostics?.errors?.slice(0, 10) ?? [],
        probeOutput: out.slice(0, 2048),
      });
    } catch (e) {
      sendJson(res, 503, { ok: false, real: true, error: e.message });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, resolve);
});
printHost(`[mac-studio] listening on http://${host}:${port} (bundle=${bundleDir}, dram=${dramMiB}MiB, bootArgs="${bootArgs}", net=${useNet})\n`);

const net = useNet
  ? new NetStack({
      backend: directBackend(),
      hostLoopback: true,
      log: (m) => printHost(`[net] ${m}\n`),
    })
  : null;

const input = () => {
  if (!pendingBytes.length) return -1;
  return pendingBytes.shift();
};

const sleepWord = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => {
  if (stopping) throw new Error('MAC_STUDIO_STOP');
  if (ms > 0) Atomics.wait(sleepWord, 0, 0, Math.min(ms, 20));
};

function requestStop(reason, code = 0) {
  if (stopping) return;
  stopping = true;
  stopReason = reason;
  exitCode = code;
  state = 'stopping';
  printHost(`\n[mac-studio] stopping (${reason}), dirty4k=${over.size} (discarded, os-bundle untouched)\n`);
  if (activeExec) {
    clearTimeout(activeExec.timer);
    activeExec.reject(new Error(`stopping:${reason}`));
    activeExec = null;
  }
  while (execQueue.length) {
    execQueue.shift().reject(new Error(`stopping:${reason}`));
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    requestStop(sig, 0);
    setTimeout(() => process.exit(exitCode), 500).unref();
  });
}

let timeoutTimer = null;
if (timeoutSec > 0) {
  timeoutTimer = setTimeout(() => {
    requestStop(`timeout_${timeoutSec}s`, 0);
  }, timeoutSec * 1000);
  timeoutTimer.unref?.();
}

const kernelBytes = fs.readFileSync(kernelPath);
const kwemuBytes = fs.readFileSync(kwemuPath);

const k = await createKernel({
  kernel: kernelBytes,
  kwemu: kwemuBytes,
  disk: hfsVolume(rawDisk, path.basename(bundleDir), appendConsole),
  env: {
    ...process.env,
    XNU_BOOTARGS: bootArgs,
    XNU_DRAM_MIB: String(dramMiB),
    ...(timeoutSec > 0 ? { XNU_TIMEOUT: String(timeoutSec + 10) } : {}),
  },
  print: appendConsole,
  input,
  net,
  sleep,
});

state = 'booting';
bootStartedAt = Date.now();

try {
  await k.boot();
} catch (e) {
  const msg = String(e?.message || e);
  if (!msg.includes('MAC_STUDIO_STOP')) {
    kernelError = msg;
    printHost(`\n[mac-studio] kernel boot exited: ${msg}\n`);
  }
} finally {
  bootFinished = true;
  if (timeoutTimer) clearTimeout(timeoutTimer);
  state = kernelError ? 'error' : 'stopped';
  printHost(
    `[mac-studio] exited state=${state} elapsed=${((Date.now() - bootStartedAt) / 1000).toFixed(1)}s ` +
    `promptReady=${Boolean(firstPromptAt)} dirty4k=${over.size} cache=${chunkCache.size} ` +
    `reads=${diskStats.reads} writes=${diskStats.writes} hits=${diskStats.cacheHits} misses=${diskStats.cacheMisses}\n`
  );
  if (net) printHost(`[mac-studio] net=${JSON.stringify(net.stats)}\n`);
  printHost(`[mac-studio] signals=${JSON.stringify(Object.fromEntries(Object.entries(signals).map(([k, v]) => [k, v.count])))}\n`);
  server.close();
  if (logFd !== null) fs.closeSync(logFd);
  process.exit(exitCode);
}
