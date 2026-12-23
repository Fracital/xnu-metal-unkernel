#!/usr/bin/env node
// Bake Studio-only kiosk auto-launch (LaunchAgent), AppSettings.xml pointing
// BaseUrl to https://roblox.in.net, and disable crash-looping/unneeded macOS
// daemons and desktop clutter directly inside work/os-bundle/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const bundleOpt = process.argv.indexOf('--bundle');
const bundleDir = bundleOpt >= 0 ? path.resolve(process.argv[bundleOpt + 1]) : path.join(ROOT, 'work/os-bundle');
const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const dryRun = process.argv.includes('--dry-run');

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

const over = new Map();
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

const mkplistCmd = (file, labels) =>
  `{ [ -s ${file} ] && plutil -convert xml1 -o - ${file} 2>/dev/null; } | /usr/bin/perl -e '`
  + `my %v; local $/; my $c = <STDIN> // ""; `
  + `while ($c =~ m{<key>([^<]*)</key>\\s*<(true|false)/>}g) { $v{$1} = $2 } `
  + `$v{$_} = "true" for @ARGV; `
  + `print qq{<?xml version="1.0" encoding="UTF-8"?>\\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\\n<plist version="1.0"><dict>\\n}; `
  + `print "<key>$_</key><$v{$_}/>\\n" for sort keys %v; print "</dict></plist>\\n"' ${labels.join(' ')} > ${file}.new && mv ${file}.new ${file}`;

// loginwindow autologin for the kiosk user (uid 501, /etc/kcpassword is already in the image): without it
// loginwindow stays at the login screen, no Aqua session exists, and the Aqua-only LaunchAgent below
// (LimitLoadToSessionType Aqua) never loads, so RobloxStudio is never started. This file used to be deleted here.
const autologinCmds = [
  'cat > /Library/Preferences/com.apple.loginwindow.plist <<\'PLIST\'',
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  '<key>autoLoginUser</key><string>xnu</string>',
  '<key>autoLoginUserUID</key><integer>501</integer>',
  '</dict></plist>',
  'PLIST',
  'chown 0:0 /Library/Preferences/com.apple.loginwindow.plist && chmod 644 /Library/Preferences/com.apple.loginwindow.plist',
];

// Gate WindowServer and runningboardd behind real readiness checks before exec'ing the
// real binary:
//   1. [ -d /var/root ] (root's home directory from dslocal /Users/root is absent until
//      late boot; runningboardd fails with "failed to resolve user's home directory:
//      [2: No such file or directory]" and WindowServer exits(1) alongside it until
//      /var/root exists, proven in diag-probe-boot.log + proof-varroot-gate.log: 0/0 exits)
//   2. /bin/launchctl print user/0 (launchd user/0 domain exists)
//   3. /usr/bin/dscl . -read /Users/root NFSHomeDirectory (OpenDirectory local node query)
// Without this, runningboardd exits(1) ~24-43 times and WindowServer exits(1) ~5 times
// during the first ~75-90s of boot under heavy CPU load.
const odGateCmds = [
  'cat > /usr/local/bin/wait-for-od.sh <<\'SH\'',
  '#!/bin/sh',
  'LABEL="${1:-daemon}"',
  'if [ $# -gt 0 ]; then',
  '  shift',
  'fi',
  'i=0',
  'max=180',
  'step=2',
  'while [ "$i" -lt "$max" ]; do',
  '  if [ -d /var/root ] && /bin/launchctl print user/0 >/dev/null 2>&1 && /usr/bin/dscl . -read /Users/root NFSHomeDirectory >/dev/null 2>&1; then',
  '    [ -w /dev/console ] && echo "[wait-for-od] ready (var/root+user/0+OD) for $LABEL after ${i}s (pid=$$)" > /dev/console 2>/dev/null || true',
  '    exec "$@"',
  '  fi',
  '  if [ "$i" -eq 0 ] || [ $((i % 20)) -eq 0 ]; then',
  '    [ -w /dev/console ] && echo "[wait-for-od] waiting for /var/root+user/0+OD before exec $LABEL (${i}s/${max}s, pid=$$)" > /dev/console 2>/dev/null || true',
  '  fi',
  '  /bin/sleep "$step"',
  '  i=$((i + step))',
  'done',
  '[ -w /dev/console ] && echo "[wait-for-od] TIMEOUT after ${max}s for $LABEL (pid=$$), exec anyway" > /dev/console 2>/dev/null || true',
  'exec "$@"',
  'SH',
  'chown 0:0 /usr/local/bin/wait-for-od.sh && chmod 755 /usr/local/bin/wait-for-od.sh',
  'plutil -replace ProgramArguments -json \'["/usr/local/bin/wait-for-od.sh","WindowServer","/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer","-daemon"]\' /System/Library/LaunchDaemons/com.apple.WindowServer.plist',
  'plutil -remove Program /System/Library/LaunchDaemons/com.apple.runningboardd.plist 2>/dev/null || true',
  'plutil -replace ProgramArguments -json \'["/usr/local/bin/wait-for-od.sh","runningboardd","/usr/libexec/runningboardd"]\' /System/Library/LaunchDaemons/com.apple.runningboardd.plist',
  'chown 0:0 /System/Library/LaunchDaemons/com.apple.WindowServer.plist /System/Library/LaunchDaemons/com.apple.runningboardd.plist && chmod 644 /System/Library/LaunchDaemons/com.apple.WindowServer.plist /System/Library/LaunchDaemons/com.apple.runningboardd.plist',
];

// Seed uid 501's LaunchServices .csstore files from uid 0's complete committed stores.
// On this image uid 0's stores (SystemDataOnly 5.97 MB + main 8.75 MB) are complete and
// lsd(0) goes idle at 0.0% CPU; uid 501's stores were saved mid-bootstrap (both 7.47 MB),
// causing lsd(501) to spin at 98% CPU for 29+ min in _LSDatabaseClean / _LSExceptions,
// deadlocking RobloxStudio inside +[NSApplication sharedApplication] -> _LSCopyServerStore.
const seedLs501Cmds = [
  'D0=/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/0/com.apple.LaunchServices.dv; D501=/private/var/folders/5l/7pk9sdwj28b05syn749w_40c0000gn/0/com.apple.LaunchServices.dv; if [ -d "$D0" ] && [ -f "$D0"/com.apple.LaunchServices-*.csstore ]; then mkdir -p "$D501" && cp -f "$D0"/SystemDataOnly-com.apple.LaunchServices-*.csstore "$D501"/ && cp -f "$D0"/com.apple.LaunchServices-*.csstore "$D501"/ && chown 501:20 "$D501"/*.csstore && chmod 600 "$D501"/*.csstore; fi; ls -la "$D0" "$D501"',
];

let cmds = [
  'mount -uw /',
  'cat > /Applications/RobloxStudio.app/Contents/MacOS/AppSettings.xml <<\'XML\'',
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Settings>',
  '<ContentFolder>content</ContentFolder>',
  '<BaseUrl>https://roblox.in.net</BaseUrl>',
  '</Settings>',
  'XML',
  'rm -f /System/Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist /System/Library/LaunchDaemons/org.xnu-wasm.roblox-studio.plist',
  'chown 0:0 /System/Library/LaunchDaemons/org.xnu-wasm.console.plist && chmod 644 /System/Library/LaunchDaemons/org.xnu-wasm.console.plist',
  'mkdir -p /Applications/RobloxStudio.app/Contents/MacOS/ClientSettings /Users/xnu/Library/Roblox /Users/xnu/Library/Preferences /usr/local/bin /Library/LaunchAgents',
  'cat > /Applications/RobloxStudio.app/Contents/MacOS/ClientSettings/ClientAppSettings.json <<\'JSON\'',
  '{',
  '  "FFlagStudioClientServerMDI": true,',
  '  "FFlagEnableClientServerMDI": true',
  '}',
  'JSON',
  'chown 0:0 /Applications/RobloxStudio.app/Contents/MacOS/ClientSettings/ClientAppSettings.json && chmod 644 /Applications/RobloxStudio.app/Contents/MacOS/ClientSettings/ClientAppSettings.json',
  'cat > /Users/xnu/Library/Roblox/GlobalBasicSettings_13_Studio.xml <<\'XML\'',
  '<roblox version="4">',
  '  <Item class="UserGameSettings" referent="RBX0">',
  '    <Properties>',
  '      <bool name="Fullscreen">false</bool>',
  '      <bool name="InFullScreen">false</bool>',
  '    </Properties>',
  '  </Item>',
  '</roblox>',
  'XML',
  'cp /Users/xnu/Library/Roblox/GlobalBasicSettings_13_Studio.xml /Users/xnu/Library/Roblox/GlobalBasicSettings_13.xml',
  'cat > /Users/xnu/Library/Preferences/com.Roblox.RobloxStudio.plist <<\'PLIST\'',
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  '<key>NSFullScreenMenuItemEverywhere</key><false/>',
  '<key>AppleMenuBarVisibleInFullscreen</key><true/>',
  '<key>FullScreen</key><false/>',
  '<key>InFullScreen</key><false/>',
  '<key>EnableClientServerMDI</key><true/>',
  '<key>StudioClientServerMDI</key><true/>',
  '<key>Studio.App.Property.EnableClientServerMDI</key><true/>',
  '</dict></plist>',
  'PLIST',
  'chown -R 501:20 /Users/xnu/Library/Roblox /Users/xnu/Library/Preferences/com.Roblox.RobloxStudio.plist && chmod 644 /Users/xnu/Library/Roblox/GlobalBasicSettings_13_Studio.xml /Users/xnu/Library/Roblox/GlobalBasicSettings_13.xml /Users/xnu/Library/Preferences/com.Roblox.RobloxStudio.plist',
  'cat > /usr/local/bin/launch-roblox-studio.sh <<\'SH\'',
  '#!/bin/sh',
  'export HOME=/Users/xnu',
  'export QT_PLUGIN_PATH=/Applications/RobloxStudio.app/Contents/Plugins/Qt5',
  'export ROBLOX_BASE_URL=https://roblox.in.net',
  'export ROBLOX_STUDIO_WINDOW_LAYOUT=docked-mdi',
  '# Enforce non-fullscreen + Client/Server MDI so Play keeps Studio UI visible.',
  '/usr/bin/defaults write com.Roblox.RobloxStudio NSFullScreenMenuItemEverywhere -bool false 2>/dev/null || true',
  '/usr/bin/defaults write com.Roblox.RobloxStudio AppleMenuBarVisibleInFullscreen -bool true 2>/dev/null || true',
  '/usr/bin/defaults write com.Roblox.RobloxStudio FullScreen -bool false 2>/dev/null || true',
  '/usr/bin/defaults write com.Roblox.RobloxStudio InFullScreen -bool false 2>/dev/null || true',
  '/usr/bin/defaults write com.Roblox.RobloxStudio EnableClientServerMDI -bool true 2>/dev/null || true',
  '/usr/bin/defaults write com.Roblox.RobloxStudio StudioClientServerMDI -bool true 2>/dev/null || true',
  'while ! /usr/bin/pgrep -x WindowServer >/dev/null 2>&1; do',
  '  /bin/sleep 0.5',
  'done',
  '/bin/sleep 1',
  'echo "[kiosk] STUDIO_LAUNCHING uid=$(id -u) pid=$$ layout=$ROBLOX_STUDIO_WINDOW_LAYOUT" >> /tmp/roblox-studio.log',
  '[ -w /dev/console ] && echo "[kiosk] STUDIO_LAUNCHING uid=$(id -u) pid=$$ layout=$ROBLOX_STUDIO_WINDOW_LAYOUT" > /dev/console 2>/dev/null || true',
  '# Guard: if a separate Roblox game/player window opens full-display over Studio,',
  '# reposition it into the central Studio viewport inset (leaving menu bar, ribbon, docks visible).',
  '(',
  '  while /bin/sleep 15; do',
  '    /usr/bin/pgrep -x RobloxStudio >/dev/null 2>&1 || continue',
  '    [ -x /usr/bin/osascript ] || break',
  '    /usr/bin/osascript -e \'tell application "System Events" to tell process "RobloxStudio"\' -e \'if (count of windows) > 1 then\' -e \'repeat with w in windows 2 thru -1\' -e \'set position of w to {16, 148}\' -e \'set size of w to {772, 596}\' -e \'end repeat\' -e \'end if\' -e \'end tell\' >/dev/null 2>&1 || true',
  '  done',
  ') &',
  'GUARD_PID=$!',
  'trap "kill $GUARD_PID 2>/dev/null || true" EXIT',
  '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio 2>&1 | /usr/bin/tee -a /tmp/roblox-studio.log /dev/console',
  'SH',
  'chown 0:0 /usr/local/bin/launch-roblox-studio.sh && chmod 755 /usr/local/bin/launch-roblox-studio.sh',
  ...autologinCmds,
  ...odGateCmds,
  ...seedLs501Cmds,
  'cat > /Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist <<\'PLIST\'',
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  '<key>Label</key><string>org.xnu-wasm.roblox-studio</string>',
  '<key>LimitLoadToSessionType</key><string>Aqua</string>',
  '<key>ProcessType</key><string>Interactive</string>',
  '<key>RunAtLoad</key><true/>',
  '<key>KeepAlive</key><true/>',
  '<key>ProgramArguments</key><array>',
  '<string>/usr/local/bin/launch-roblox-studio.sh</string>',
  '</array>',
  '<key>StandardOutPath</key><string>/tmp/roblox-studio.log</string>',
  '<key>StandardErrorPath</key><string>/tmp/roblox-studio.log</string>',
  '</dict></plist>',
  'PLIST',
  'chown 0:0 /Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist && chmod 644 /Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist',
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.security.xprotectd',
    'com.apple.vsdbutil',
    'com.apple.modelcatalogd',
    'com.apple.corerepaird',
    'com.apple.DumpPanic',
    'com.apple.mediaremoted',
    'com.apple.uarpassetmanagerd',
  ]),
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.iomfb_fdr_loader',
    'com.apple.iomfb_bics_daemon',
    'com.apple.UpdateSettings',
    'com.apple.remoted',
    'com.apple.nfsconf',
    'com.apple.watchdogd',
    'com.apple.warmd',
  ]),
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.firmwaresyncd',
    'com.apple.ManagedClient.startup',
    'com.apple.IFCStart',
    'com.apple.InstallerProgress',
    'com.apple.pfctl',
    'com.apple.thermalmonitord',
    'com.apple.locationd',
  ]),
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.CSCSupportd',
    'com.apple.autofsd',
    'com.apple.scsid',
    'com.apple.dasd',
    'com.apple.revisiond',
    'com.apple.peakpowermanagerd',
    'com.apple.smb.preferences',
  ]),
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.corebrightnessd',
    'com.apple.cmio.registerassistantservice',
    'com.apple.powerexperienced',
    'com.apple.PowerUIAgent',
    'org.cups.cupsd',
    'com.apple.Kerberos.digest-service',
    'com.apple.mobileassetd',
  ]),
  '/usr/bin/perl -i -pe \'s{<key>com\\.apple\\.(backgroundtaskmanagementd|aslmanager|systemstatusd|eligibilityd)</key><true/>}{<key>com.apple.$1</key><false/>}\' /private/var/db/com.apple.xpc.launchd/disabled.plist',
  '/usr/bin/perl -i -pe \'s{<key>com\\.apple\\.(colorsync\\.displayservices|colorsyncd)</key><true/>}{<key>com.apple.$1</key><false/>}\' /private/var/db/com.apple.xpc.launchd/disabled.plist',
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.plist', [
    'com.apple.configureLocalKDC',
    'com.apple.endpointsecurity.endpointsecurityd',
    'com.apple.AmbientDisplayAgent',
    'com.apple.iconservices.iconservicesd',
    'com.apple.iconservices.iconservicesagent',
    'com.apple.ReportCrash.Root',
  ]),
  mkplistCmd('/private/var/db/com.apple.xpc.launchd/disabled.501.plist', [
    'com.apple.Finder',
    'com.apple.SystemUIServer.agent',
    'com.apple.notificationcenterui.agent',
    'com.apple.controlcenter',
    'com.apple.wallpaper.agent',
    'com.apple.universalaccessd',
    'com.apple.iconservices.iconservicesagent',
    'com.apple.ReportCrash',
  ]),
  '/usr/bin/perl -i -pe \'s{<key>com\\.apple\\.(WindowManager|Dock\\.agent)</key><true/>}{<key>com.apple.$1</key><false/>}\' /private/var/db/com.apple.xpc.launchd/disabled.501.plist',
  'ls -la /Applications/RobloxStudio.app/Contents/MacOS/AppSettings.xml /Applications/RobloxStudio.app/Contents/MacOS/ClientSettings/ClientAppSettings.json /Users/xnu/Library/Roblox/GlobalBasicSettings_13_Studio.xml /Users/xnu/Library/Preferences/com.Roblox.RobloxStudio.plist /usr/local/bin/launch-roblox-studio.sh /System/Library/LaunchDaemons/org.xnu-wasm.console.plist /Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist',
  'grep WindowManager /private/var/db/com.apple.xpc.launchd/disabled.501.plist || echo "WindowManager not in disabled.501.plist"',
  'sync; /sbin/mount -ur /; sync; echo KIOSK_BAKE_DONE',
];

// --autologin-only: just the loginwindow autologin plist (the rest of the bake is already in the bundle)
if (process.argv.includes('--autologin-only')) cmds = ['mount -uw /', ...autologinCmds, 'ls -la /Library/Preferences/com.apple.loginwindow.plist', 'sync; /sbin/mount -ur /; sync; echo KIOSK_BAKE_DONE'];

// --seed-ls-501-only: seed uid 501's LaunchServices .csstore files from uid 0's complete stores
if (process.argv.includes('--seed-ls-501-only')) cmds = ['mount -uw /', ...seedLs501Cmds, 'sync; /sbin/mount -ur /; sync; echo KIOSK_BAKE_DONE'];

// --od-gate-only: just the wait-for-od.sh wrapper and WindowServer/runningboardd LaunchDaemon plists
if (process.argv.includes('--od-gate-only')) cmds = ['mount -uw /', ...odGateCmds, 'plutil -p /System/Library/LaunchDaemons/com.apple.WindowServer.plist | grep -A 5 ProgramArguments', 'plutil -p /System/Library/LaunchDaemons/com.apple.runningboardd.plist | grep -A 4 ProgramArguments', 'ls -la /usr/local/bin/wait-for-od.sh', 'sync; /sbin/mount -ur /; sync; echo KIOSK_BAKE_DONE'];

// --diag-only: send WindowServer's and runningboardd's stderr (os_log, OS_ACTIVITY_DT_MODE=1) to the console
// so the reason for an exit(1) is in the boot log. Use it on a copy of the bundle (--bundle DIR), not the kiosk.
if (process.argv.includes('--diag-only')) {
  const dp = (n) => `/System/Library/LaunchDaemons/com.apple.${n}.plist`;
  cmds = ['mount -uw /'];
  for (const n of ['WindowServer', 'runningboardd']) {
    cmds.push(`plutil -insert EnvironmentVariables -dictionary ${dp(n)} 2>/dev/null; plutil -replace EnvironmentVariables.OS_ACTIVITY_DT_MODE -string 1 ${dp(n)}; plutil -replace StandardErrorPath -string /dev/console ${dp(n)}; plutil -replace StandardOutPath -string /dev/console ${dp(n)}; plutil -p ${dp(n)} | grep -E 'DT_MODE|StandardErrorPath'`);
  }
  cmds.push('sync; /sbin/mount -ur /; sync; echo KIOSK_BAKE_DONE');
}

let out = '';
let since = 0;
let bakeDone = false;
const inQ = [];
const print = (s) => {
  out += s;
  process.stdout.write(s);
  if (!bakeDone && out.includes('KIOSK_BAKE_DONE')) {
    bakeDone = true;
    console.log('\n[kiosk] KIOSK_BAKE_DONE detected!');
  }
};
const input = () => {
  if (inQ.length) return inQ.shift();
  const tail = out.slice(since);
  if (!bakeDone && cmds.length && /(?:(?:root|I have no name!)# |\n> )$/.test(tail)) {
    const line = cmds.shift();
    since = out.length;
    for (const ch of Buffer.from(line + '\n', 'utf8')) inQ.push(ch);
    return inQ.shift();
  }
  return -1;
};

const k = await createKernel({
  kernel: fs.readFileSync(path.join(ROOT, 'work/build/xnu.wasm')),
  kwemu: fs.readFileSync(path.join(ROOT, 'work/build/kwemu.wasm')),
  disk: hfsVolume(raw, 'os-bundle', print),
  env: { XNU_BOOTARGS: '-s', XNU_DRAM_MIB: '2048', XNU_TIMEOUT: '120' },
  print,
  input,
  sleep: () => {
    if (bakeDone) throw new Error('KIOSK_STOP');
  },
});

try {
  await k.boot();
} catch (e) {
  if (!String(e?.message || e).includes('KIOSK_STOP')) throw e;
}

if (!bakeDone) {
  console.error(`[kiosk] FAILED: KIOSK_BAKE_DONE not reached (remaining=${cmds.length}, dirty4k=${over.size})`);
  process.exit(1);
}

const cs = man.chunkSize;
const dirtyBlocks = new Set();
for (const blk of over.keys()) {
  dirtyBlocks.add(Math.floor((blk * 4096) / cs));
}
if (dryRun) {
  console.log(`[kiosk] DRY-RUN OK: ${dirtyBlocks.size} dirty 2 MiB blocks (${over.size} 4 KiB pages), os-bundle untouched`);
  process.exit(0);
}
console.log(`[kiosk] committing ${dirtyBlocks.size} dirty 2 MiB blocks (${over.size} 4 KiB pages)...`);

let updated = 0;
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
        [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
    const tmp = `${outFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, br);
    fs.renameSync(tmp, outFile);
  }
  man.blocks[b] = hash;
  updated++;
}

if (updated > 0) {
  man.uniqueChunks = new Set(man.blocks.filter(Boolean)).size;
  const tmpMan = `${manPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpMan, JSON.stringify(man));
  fs.renameSync(tmpMan, manPath);
}

console.log(`[kiosk] OK: updated=${updated}/${dirtyBlocks.size} dirty blocks, uniqueChunks=${man.uniqueChunks}`);
