#!/usr/bin/env node
// Headless XNU-WASM probe for launching the real macOS ARM64 RobloxStudio binary
// against work/os-bundle/ using an in-memory COW overlay (never writes os-bundle).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { PromptTail } from './prompt.mjs';
import { NetStack } from '../../work/vendor/net.mjs';
import { directBackend } from '../../work/vendor/net-node.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const bundleDir = path.join(ROOT, 'work/os-bundle');
const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const tarPath = process.argv[2] || '/tmp/rs-probe/rs-min.tar';
const logPath = process.argv[3] || '/tmp/rs-probe/xnu-probe.log';

if (!fs.existsSync(tarPath)) {
  console.error(`Missing tar: ${tarPath}`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  if (req.url === '/rs-min.tar') {
    const st = fs.statSync(tarPath);
    res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Length': st.size });
    fs.createReadStream(tarPath).pipe(res);
    return;
  }
  if (req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  res.writeHead(404);
  res.end('not found\n');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
console.log(`[probe] serving ${tarPath} (${(fs.statSync(tarPath).size / 1048576).toFixed(1)} MiB) on 127.0.0.1:${port}`);

const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const cache = new Map();
function readBlock(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = cache.get(h);
  if (!d) {
    d = zlib.brotliDecompressSync(fs.readFileSync(path.join(chunksDir, `${h}.bin.br`)));
    cache.set(h, d);
    if (cache.size > 128) cache.delete(cache.keys().next().value);
  }
  return d;
}

const over = new Map(); // 4 KiB block -> Uint8Array(4096), strictly in-memory
const raw = {
  size: man.virtualSize,
  ro: false,
  read(u8, pos) {
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      const d = readBlock(b);
      if (!d) continue;
      const bs = b * cs;
      const s = Math.max(pos, bs), e = Math.min(end, bs + d.length);
      u8.set(d.subarray(s - bs, e - bs), s - pos);
    }
    const b0 = Math.floor(pos / 4096), b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      const o = over.get(blk);
      if (!o) continue;
      const os = blk * 4096;
      const s = Math.max(pos, os), e = Math.min(end, os + 4096);
      u8.set(o.subarray(s - os, e - os), s - pos);
    }
    return u8.length;
  },
  write(u8, pos) {
    const end = pos + u8.length;
    const b0 = Math.floor(pos / 4096), b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      let o = over.get(blk);
      if (!o) {
        o = new Uint8Array(4096);
        raw.read(o, blk * 4096);
        over.set(blk, o);
      }
      const os = blk * 4096;
      const s = Math.max(pos, os), e = Math.min(end, os + 4096);
      o.set(u8.subarray(s - pos, e - pos), s - os);
    }
    return u8.length;
  },
};

const logFd = fs.openSync(logPath, 'w');
const tail = new PromptTail('');
const print = (s) => {
  process.stdout.write(s);
  fs.writeSync(logFd, s);
  tail.push(s);
};

const net = new NetStack({
  backend: directBackend(),
  hostLoopback: true,
  log: (m) => print(`[net] ${m}\n`),
});

const cmds = [
  'set +H',
  'mount -uw /',
  'ifconfig lo0 127.0.0.1 up; ifconfig en0 10.0.2.15 netmask 255.255.255.0 up; route add default 10.0.2.2',
  `echo "PING=$(curl -sS --max-time 10 http://10.0.2.2:${port}/ping)"`,
  `mkdir -p /tmp/rs && cd /tmp/rs && curl -sS --max-time 120 http://10.0.2.2:${port}/rs-min.tar | tar xf - && echo TAR_RC=$?`,
  'chmod +x /tmp/rs/RobloxStudio.app/Contents/MacOS/RobloxStudio && ls -lh /tmp/rs/RobloxStudio.app/Contents/MacOS/RobloxStudio',
  'QT_PLUGIN_PATH=/tmp/rs/RobloxStudio.app/Contents/Plugins/Qt5 /usr/bin/perl -e \'alarm 20; exec @ARGV\' /tmp/rs/RobloxStudio.app/Contents/MacOS/RobloxStudio > /tmp/rs-out.txt 2>&1; echo EXIT_RC=$?; wc -l /tmp/rs-out.txt',
  'cat /tmp/rs-out.txt | head -n 120; echo ---TAIL---; cat /tmp/rs-out.txt | tail -n 120',
  'echo PROBE_ALL_DONE',
];

let pending = [];
let done = false;
let sentCount = 0;

const input = () => {
  if (!pending.length && tail.has() && !done) {
    if (!cmds.length) {
      done = true;
      return -1;
    }
    const line = cmds.shift();
    sentCount++;
    print(`\n[probe] >>> (${sentCount}) ${line}\n`);
    pending = [...Buffer.from(line + '\n', 'utf8')];
    tail.reset('');
  }
  return pending.length ? pending.shift() : -1;
};

const kernel = fs.readFileSync(path.join(ROOT, 'work/build/xnu.wasm'));
const kwemu = fs.readFileSync(path.join(ROOT, 'work/build/kwemu.wasm'));

const k = await createKernel({
  kernel,
  kwemu,
  disk: hfsVolume(raw, 'os-bundle', print),
  env: {
    XNU_BOOTARGS: '-s',
    XNU_DRAM_MIB: '2048',
    XNU_TIMEOUT: '240',
  },
  print,
  input,
  net,
  sleep: () => {
    if (done) throw new Error('PROBE_STOP');
  },
});

const timer = setTimeout(() => {
  print('\n[probe] TIMEOUT (240s)\n');
  server.close();
  fs.closeSync(logFd);
  process.exit(2);
}, 240_000);
timer.unref?.();

try {
  await k.boot();
} catch (e) {
  if (!String(e?.message || e).includes('PROBE_STOP')) {
    print(`\n[probe] boot error: ${e?.stack || e}\n`);
  }
}

print(`\n[probe] done. dirty4k=${over.size} (discarded, os-bundle untouched). net=${JSON.stringify(net.stats)}\n`);
server.close();
fs.closeSync(logFd);
process.exit(0);
