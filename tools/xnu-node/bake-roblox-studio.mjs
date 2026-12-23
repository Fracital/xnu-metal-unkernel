#!/usr/bin/env node
// Bake the full real macOS ARM64 RobloxStudio.app from work/roblox-studio-mac.img
// into /Applications/RobloxStudio.app inside work/os-bundle/.
//
// Streams RobloxStudio.app directly out of the HFSX image over loopback HTTP as a
// POSIX ustar/PAX tar (zero temporary extraction on devbox disk), extracts it
// inside a single-user (-s) XNU-WASM boot, chowns to 0:0, commits only dirty
// 2 MiB .bin.br chunks back to work/os-bundle/, verifies with hfsQuick, then
// runs a 30s multi-user boot to record sorted unique hotBlocks in manifest.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { hfsQuick } from '../../host/hfs-rootown.mjs';
import { PromptTail } from './prompt.mjs';
import { NetStack } from '../../work/vendor/net.mjs';
import { directBackend } from '../../work/vendor/net-node.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const bundleDir = path.join(ROOT, 'work/os-bundle');
const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const imgPath = path.join(ROOT, 'work/roblox-studio-mac.img');
const hotOnly = process.argv.includes('--hot-only');
const multiSec = 30;

// --- Minimal HFS+/HFSX catalog reader for streaming RobloxStudio.app ---
function scanHfsApp(fd, rootPrefix = 'RobloxStudio.app') {
  const vh = Buffer.alloc(512);
  fs.readSync(fd, vh, 0, 512, 1024);
  const sig = vh.toString('ascii', 0, 2);
  if (sig !== 'HX' && sig !== 'H+') throw new Error(`Not HFS+/HFSX: ${sig}`);
  const blockSize = vh.readUInt32BE(40);
  const catExtents = [];
  let covered = 0;
  for (let i = 0; i < 8; i++) {
    const start = vh.readUInt32BE(0x110 + 16 + i * 8);
    const count = vh.readUInt32BE(0x110 + 20 + i * 8);
    if (count) {
      catExtents.push({ start, count, fileBlock: covered });
      covered += count;
    }
  }
  const catBlocks = vh.readUInt32BE(0x110 + 12);
  if (covered < catBlocks) throw new Error('Catalog uses extents overflow file');
  const catPos = (off) => {
    const fb = Math.floor(off / blockSize);
    const e = catExtents.find((x) => fb >= x.fileBlock && fb < x.fileBlock + x.count);
    return (e.start + fb - e.fileBlock) * blockSize + (off % blockSize);
  };
  const readCat = (buf, off) => {
    for (let o = 0; o < buf.length; o += Math.min(blockSize, buf.length - o)) {
      const len = Math.min(blockSize, buf.length - o);
      fs.readSync(fd, buf, o, len, catPos(off + o));
    }
  };

  const head = Buffer.alloc(512);
  readCat(head, 0);
  const nodeSize = head.readUInt16BE(32);
  const firstLeaf = head.readUInt32BE(24);
  const folders = new Map();
  const rawEntries = [];
  const node = Buffer.alloc(nodeSize);

  for (let n = firstLeaf; n; ) {
    readCat(node, n * nodeSize);
    const next = node.readUInt32BE(0);
    const kind = node.readInt8(8);
    const num = node.readUInt16BE(10);
    if (kind !== -1) throw new Error(`Catalog node ${n} is not a leaf (${kind})`);
    for (let r = 0; r < num; r++) {
      const off = node.readUInt16BE(nodeSize - 2 * (r + 1));
      const keyLen = node.readUInt16BE(off);
      const parentID = node.readUInt32BE(off + 2);
      const nameLen = node.readUInt16BE(off + 6);
      let name = '';
      for (let i = 0; i < nameLen; i++) name += String.fromCharCode(node.readUInt16BE(off + 8 + i * 2));
      const rec = off + 2 + keyLen;
      const type = node.readInt16BE(rec);
      if (type === 1) {
        const id = node.readUInt32BE(rec + 8);
        const mode = node.readUInt16BE(rec + 32 + 10);
        const mtimeRaw = node.readUInt32BE(rec + 16);
        const mtime = mtimeRaw > 2082844800 ? mtimeRaw - 2082844800 : 0;
        folders.set(id, { parentID, name, mode, mtime });
        rawEntries.push({ kind: 'dir', id, parentID, name, mode, mtime, size: 0, extents: [] });
      } else if (type === 2) {
        const mode = node.readUInt16BE(rec + 32 + 10);
        const mtimeRaw = node.readUInt32BE(rec + 16);
        const mtime = mtimeRaw > 2082844800 ? mtimeRaw - 2082844800 : 0;
        const size = Number(node.readBigUInt64BE(rec + 88));
        const totalBlocks = node.readUInt32BE(rec + 88 + 12);
        const extents = [];
        let fcov = 0;
        for (let i = 0; i < 8; i++) {
          const s = node.readUInt32BE(rec + 88 + 16 + i * 8);
          const c = node.readUInt32BE(rec + 88 + 20 + i * 8);
          if (c) {
            extents.push({ start: s, count: c });
            fcov += c;
          }
        }
        if (fcov < totalBlocks) throw new Error(`File ${name} uses extents overflow`);
        const fmt = mode & 0xf000;
        if (fmt === 0xa000) {
          rawEntries.push({ kind: 'symlink', parentID, name, mode, mtime, size, extents });
        } else if (fmt === 0x8000) {
          rawEntries.push({ kind: 'file', parentID, name, mode, mtime, size, extents });
        }
      }
    }
    n = next;
  }

  const getPath = (pid, name) => {
    const parts = [name];
    let cur = pid;
    while (cur && cur !== 1 && cur !== 2) {
      const f = folders.get(cur);
      if (!f) break;
      parts.push(f.name);
      cur = f.parentID;
    }
    return parts.reverse().join('/');
  };

  const prefixSlash = rootPrefix + '/';
  const stripLen = rootPrefix.lastIndexOf('/') + 1; // keep "RobloxStudio.app"
  const out = [];
  for (const e of rawEntries) {
    const full = getPath(e.parentID, e.name);
    if (full !== rootPrefix && !full.startsWith(prefixSlash)) continue;
    const tarPath = full.slice(stripLen);
    let linkTarget = '';
    if (e.kind === 'symlink') {
      const tb = Buffer.alloc(e.size);
      let pos = 0;
      for (const ext of e.extents) {
        const len = Math.min(ext.count * blockSize, e.size - pos);
        if (len <= 0) break;
        fs.readSync(fd, tb, pos, len, ext.start * blockSize);
        pos += len;
      }
      linkTarget = tb.toString('utf8');
    }
    out.push({ ...e, tarPath, linkTarget });
  }

  const order = { dir: 0, file: 1, symlink: 2 };
  out.sort((a, b) => {
    if (order[a.kind] !== order[b.kind]) return order[a.kind] - order[b.kind];
    return a.tarPath < b.tarPath ? -1 : a.tarPath > b.tarPath ? 1 : 0;
  });
  return { blockSize, entries: out };
}

function paxLine(key, val) {
  const body = ` ${key}=${val}\n`;
  let len = Buffer.byteLength(body) + 2;
  for (let i = 0; i < 6; i++) {
    const s = `${len}${body}`;
    const actual = Buffer.byteLength(s);
    if (actual === len) return Buffer.from(s, 'utf8');
    len = actual;
  }
  throw new Error(`PAX length failed for ${key}`);
}

function buildTarHeader(name, mode, size, mtime, typeflag, linkname = '') {
  const buf = Buffer.alloc(512, 0);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  buf.write(`${(mode & 0o7777).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  buf.write('0000000\0', 108, 8, 'ascii');
  buf.write('0000000\0', 116, 8, 'ascii');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  buf.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 1, 'ascii');
  if (linkname) buf.write(linkname.slice(0, 100), 157, 100, 'utf8');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  buf.write('root', 265, 32, 'ascii');
  buf.write('wheel', 297, 32, 'ascii');
  buf.write('0000000\0', 329, 8, 'ascii');
  buf.write('0000000\0', 337, 8, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return buf;
}

function buildEntryHeaders(e) {
  const name = e.kind === 'dir' ? `${e.tarPath}/` : e.tarPath;
  const isLongPath = Buffer.byteLength(name) > 100;
  const isLongLink = e.kind === 'symlink' && Buffer.byteLength(e.linkTarget) > 100;
  const mode = e.kind === 'dir' ? 0o755 : e.kind === 'symlink' ? 0o777 : (e.mode & 0o111) ? 0o755 : 0o644;
  const typeflag = e.kind === 'dir' ? '5' : e.kind === 'symlink' ? '2' : '0';
  const size = e.kind === 'file' ? e.size : 0;
  const parts = [];
  if (isLongPath || isLongLink) {
    const paxChunks = [];
    if (isLongPath) paxChunks.push(paxLine('path', name));
    if (isLongLink) paxChunks.push(paxLine('linkpath', e.linkTarget));
    const paxData = Buffer.concat(paxChunks);
    parts.push(buildTarHeader('PaxHeader/entry', 0o644, paxData.length, e.mtime, 'x'));
    parts.push(paxData);
    const pad = (512 - (paxData.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  const safeName = isLongPath ? name.slice(-99) : name;
  const safeLink = isLongLink ? e.linkTarget.slice(-99) : e.linkTarget;
  parts.push(buildTarHeader(safeName, mode, size, e.mtime, typeflag, safeLink));
  return Buffer.concat(parts);
}

function calcTarSize(entries) {
  let total = 1024; // EOF 2x512 zero blocks
  for (const e of entries) {
    total += buildEntryHeaders(e).length;
    if (e.kind === 'file' && e.size > 0) {
      total += Math.ceil(e.size / 512) * 512;
    }
  }
  return total;
}

async function writeWithBackpressure(res, buf) {
  if (res.destroyed) throw new Error('Client disconnected');
  if (!res.write(buf)) {
    await new Promise((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(new Error('Client closed')); };
      const cleanup = () => {
        res.off('drain', onDrain);
        res.off('close', onClose);
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
    });
  }
}

// --- OS bundle block device ---
function makeBundleDisk(man, trackRead = null, trackWrite = null) {
  const cs = man.chunkSize;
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
  const over = new Map(); // 4 KiB block -> Uint8Array(4096)
  const raw = {
    size: man.virtualSize,
    ro: false,
    read(u8, pos) {
      u8.fill(0);
      const end = pos + u8.length;
      for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
        if (trackRead) trackRead.add(b);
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
        if (trackWrite) trackWrite.add(Math.floor((blk * 4096) / cs));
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
  return { raw, over, readBlock };
}

function updateManifestStats(man) {
  const unique = new Set();
  let zeroBlocks = 0;
  for (const h of man.blocks) {
    if (!h) zeroBlocks++;
    else unique.add(h);
  }
  man.uniqueChunks = unique.size;
  man.zeroBlocks = zeroBlocks;
  man.dedupedBlocks = man.blocks.length - zeroBlocks - unique.size;
}

const kernel = fs.readFileSync(path.join(ROOT, 'work/build/xnu.wasm'));
const kwemu = fs.readFileSync(path.join(ROOT, 'work/build/kwemu.wasm'));
const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));

let studioWrittenBlocks = new Set();
let dirtyBlockCount = 0;

if (!hotOnly) {
  const imgFd = fs.openSync(imgPath, 'r');
  const { blockSize, entries } = scanHfsApp(imgFd);
  const dirs = entries.filter((e) => e.kind === 'dir').length;
  const files = entries.filter((e) => e.kind === 'file').length;
  const syms = entries.filter((e) => e.kind === 'symlink').length;
  const fileBytes = entries.reduce((a, e) => a + (e.kind === 'file' ? e.size : 0), 0);
  const tarSize = calcTarSize(entries);
  console.log(
    `[bake] scanned ${imgPath}: dirs=${dirs} files=${files} symlinks=${syms} ` +
    `payload=${(fileBytes / 1048576).toFixed(1)} MiB tar=${(tarSize / 1048576).toFixed(1)} MiB`
  );

  const server = http.createServer(async (req, res) => {
    if (req.url === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok\n');
      return;
    }
    if (req.url === '/roblox-studio.tar') {
      res.writeHead(200, {
        'Content-Type': 'application/x-tar',
        'Content-Length': String(tarSize),
      });
      const ioBuf = Buffer.allocUnsafe(1024 * 1024);
      let sent = 0;
      try {
        let lastLog = 0;
        for (const e of entries) {
          const hdr = buildEntryHeaders(e);
          await writeWithBackpressure(res, hdr);
          sent += hdr.length;
          if (e.kind === 'file' && e.size > 0) {
            let rem = e.size;
            for (const ext of e.extents) {
              if (rem <= 0) break;
              let diskPos = ext.start * blockSize;
              let extRem = Math.min(ext.count * blockSize, rem);
              while (extRem > 0) {
                const n = Math.min(extRem, ioBuf.length);
                fs.readSync(imgFd, ioBuf, 0, n, diskPos);
                await writeWithBackpressure(res, ioBuf.subarray(0, n));
                diskPos += n;
                extRem -= n;
                rem -= n;
                sent += n;
                if (sent - lastLog >= 64 * 1048576) {
                  lastLog = sent;
                  console.log(`[bake] stream progress: ${(sent / 1048576).toFixed(1)} / ${(tarSize / 1048576).toFixed(1)} MiB`);
                }
              }
            }
            const pad = (512 - (e.size % 512)) % 512;
            if (pad) {
              await writeWithBackpressure(res, Buffer.alloc(pad, 0));
              sent += pad;
            }
          }
        }
        await writeWithBackpressure(res, Buffer.alloc(1024, 0));
        sent += 1024;
        res.end();
        console.log(`[bake] tar stream finished: sent=${sent} bytes (expected=${tarSize})`);
      } catch (err) {
        console.error(`[bake] tar stream error: ${err?.message || err}`);
        if (!res.headersSent) res.writeHead(500);
        res.destroy();
      }
      return;
    }
    res.writeHead(404);
    res.end('not found\n');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log(`[bake] serving /roblox-studio.tar on 127.0.0.1:${port}`);

  const { raw, over } = makeBundleDisk(man, null, studioWrittenBlocks);
  const tail = new PromptTail('');
  let bakeDone = false;
  let allOut = '';
  const print = (s) => {
    process.stdout.write(s);
    tail.push(s);
    allOut += s;
    if (allOut.length > 65536) allOut = allOut.slice(-65536);
    if (!bakeDone && allOut.includes('BAKE_ALL_DONE')) {
      bakeDone = true;
      console.log('\n[bake] BAKE_ALL_DONE detected!');
    }
  };

  const net = new NetStack({
    backend: directBackend(),
    hostLoopback: true,
    log: (m) => print(`[net] ${m}\n`),
  });

  const cmds = [
    'set +H',
    'mount -uw /',
    'df -h /',
    'rm -rf /Applications/RobloxStudio.app',
    'ifconfig lo0 127.0.0.1 up; ifconfig en0 10.0.2.15 netmask 255.255.255.0 up; route add default 10.0.2.2',
    `echo "PING=$(curl -sS --max-time 10 http://10.0.2.2:${port}/ping)"`,
    `cd /Applications && curl -sS --max-time 600 http://10.0.2.2:${port}/roblox-studio.tar | tar xf - && echo TAR_RC=$?`,
    'chown -R 0:0 /Applications/RobloxStudio.app && echo CHOWN_RC=$?',
    'ls -la /Applications/RobloxStudio.app/Contents /Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio',
    'ls -la /Applications/RobloxStudio.app/Contents/Frameworks/QtCore.framework',
    'df -h /',
    'sync; /sbin/mount -ur /; sync; echo BAKE_ALL_""DONE',
  ];

  let pending = [];
  let sentCount = 0;
  const input = () => {
    if (!pending.length && tail.has() && !bakeDone && cmds.length) {
      const line = cmds.shift();
      sentCount++;
      print(`\n[bake] >>> (${sentCount}) ${line}\n`);
      pending = [...Buffer.from(line + '\n', 'utf8')];
      tail.reset('');
    }
    return pending.length ? pending.shift() : -1;
  };

  const k = await createKernel({
    kernel,
    kwemu,
    disk: hfsVolume(raw, 'os-bundle', print),
    env: {
      XNU_BOOTARGS: '-s',
      XNU_DRAM_MIB: '2048',
      XNU_TIMEOUT: '900',
    },
    print,
    input,
    net,
    sleep: () => {
      if (bakeDone) throw new Error('BAKE_STOP');
    },
  });

  const timer = setTimeout(() => {
    console.error('\n[bake] TIMEOUT (900s)');
    server.close();
    fs.closeSync(imgFd);
    process.exit(2);
  }, 900_000);
  timer.unref?.();

  try {
    await k.boot();
  } catch (e) {
    if (!String(e?.message || e).includes('BAKE_STOP')) {
      console.error(`\n[bake] boot error: ${e?.stack || e}`);
      server.close();
      fs.closeSync(imgFd);
      process.exit(1);
    }
  }
  clearTimeout(timer);
  server.close();
  fs.closeSync(imgFd);

  if (!bakeDone) {
    console.error(`[bake] FAILED: BAKE_ALL_DONE not reached (remaining cmds=${cmds.length}, dirty4k=${over.size})`);
    process.exit(1);
  }

  const cs = man.chunkSize;
  const dirtyBlocks = new Set();
  for (const blk of over.keys()) dirtyBlocks.add(Math.floor((blk * 4096) / cs));
  console.log(`[bake] committing ${dirtyBlocks.size} dirty 2 MiB blocks (${over.size} 4 KiB pages)...`);

  let updated = 0;
  let newChunkBytes = 0;
  for (const b of [...dirtyBlocks].sort((a, b) => a - b)) {
    const pos = b * cs;
    const len = Math.min(cs, man.virtualSize - pos);
    const buf = new Uint8Array(len);
    raw.read(buf, pos);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (man.blocks[b] === hash) continue;
    const outFile = path.join(chunksDir, `${hash}.bin.br`);
    if (!fs.existsSync(outFile)) {
      const br = zlib.brotliCompressSync(buf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
        },
      });
      const tmp = `${outFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, br);
      fs.renameSync(tmp, outFile);
      newChunkBytes += br.length;
    }
    man.blocks[b] = hash;
    updated++;
  }
  dirtyBlockCount = updated;
  updateManifestStats(man);

  fs.writeFileSync(`${manPath}.tmp`, JSON.stringify(man));
  fs.renameSync(`${manPath}.tmp`, manPath);
  console.log(
    `[bake] committed updated=${updated} dirty 2 MiB blocks ` +
    `(+${(newChunkBytes / 1048576).toFixed(1)} MiB brotli), ` +
    `studioWrittenBlocks=${studioWrittenBlocks.size}`
  );
} else {
  // Re-use previous hotBlocks as baseline if --hot-only is passed
  if (Array.isArray(man.hotBlocks)) {
    for (const b of man.hotBlocks) studioWrittenBlocks.add(b);
  }
}

// --- Verify via hfsQuick ---
const { readBlock: verifyReadBlock } = makeBundleDisk(man);
const roVol = {
  size: man.virtualSize,
  read(u8, pos) {
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      const d = verifyReadBlock(b);
      if (!d) continue;
      const bs = b * cs;
      const s = Math.max(pos, bs), e = Math.min(end, bs + d.length);
      u8.set(d.subarray(s - bs, e - bs), s - pos);
    }
  },
};
const check = hfsQuick(roVol, ['Applications', 'RobloxStudio.app', 'Contents', 'MacOS', 'RobloxStudio']);
console.log('[bake] hfsQuick Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio =>', JSON.stringify(check));
if (!check?.found) {
  console.error('[bake] FAILED hfsQuick verification!');
  process.exit(1);
}

// --- Phase 2: 30s multi-user boot to record hotBlocks ---
console.log(`[bake] running ${multiSec}s multi-user boot to record hotBlocks...`);
const bootTouchedBlocks = new Set();
const { raw: muRaw } = makeBundleDisk(man, bootTouchedBlocks, bootTouchedBlocks);
const muStart = Date.now();
let muStop = false;
const muTimer = setTimeout(() => { muStop = true; }, multiSec * 1000);
muTimer.unref?.();

const muK = await createKernel({
  kernel,
  kwemu,
  disk: hfsVolume(muRaw, 'os-bundle', () => {}),
  env: {
    XNU_BOOTARGS: '',
    XNU_DRAM_MIB: '2048',
    XNU_TIMEOUT: String(multiSec + 5),
  },
  print: (s) => {
    if (s.length && process.env.VERBOSE_MU) process.stdout.write(s);
  },
  input: () => -1,
  sleep: () => {
    if (muStop || Date.now() - muStart >= multiSec * 1000) {
      muStop = true;
      throw new Error('MU_STOP');
    }
  },
});

try {
  await muK.boot();
} catch (e) {
  if (!String(e?.message || e).includes('MU_STOP')) {
    console.log(`[bake] multi-user boot ended early: ${e?.message || e}`);
  }
}
clearTimeout(muTimer);

const hotSet = new Set();
for (const b of bootTouchedBlocks) hotSet.add(b);
for (const b of studioWrittenBlocks) hotSet.add(b);
man.hotBlocks = [...hotSet].sort((a, b) => a - b);

fs.writeFileSync(`${manPath}.tmp`, JSON.stringify(man));
fs.renameSync(`${manPath}.tmp`, manPath);

console.log(
  `[bake] DONE: dirtyBlocks=${dirtyBlockCount} ` +
  `bootTouched=${bootTouchedBlocks.size} studioWritten=${studioWrittenBlocks.size} ` +
  `hotBlocks=${man.hotBlocks.length} elapsed=${((Date.now() - muStart) / 1000).toFixed(1)}s`
);
process.exit(0);
