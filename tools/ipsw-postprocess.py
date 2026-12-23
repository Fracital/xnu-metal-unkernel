#!/usr/bin/env python3
"""Post-process an extracted macOS IPSW root tree on Linux for xnu-metal-unkernel.

Replicates scripts/make-disk.sh and tools/xnu-gui/desktop-user.sh using Python's
standard library (plistlib, hashlib, uuid) without requiring macOS tools.
"""
import argparse
import hashlib
import os
import plistlib
import shutil
import stat
import tarfile
import uuid


CONSOLE_PLIST = b"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>org.xnu-wasm.console</string>
<key>ProgramArguments</key><array><string>/usr/bin/perl</string><string>-e</string>
<string>use POSIX qw(setsid); setsid(); open(my $t, "+&lt;", "/dev/console") or die "console: $!"; ioctl($t, 0x20007461, 0); open(STDIN, "&lt;&amp;", $t); open(STDOUT, "&gt;&amp;", $t); open(STDERR, "&gt;&amp;", $t); exec "/bin/bash", "-i";</string></array>
<key>EnvironmentVariables</key><dict><key>PS1</key><string>xnu-wasm# </string><key>HOME</key><string>/var/root</string><key>TERM</key><string>xterm-256color</string></dict>
<key>KeepAlive</key><true/>
</dict>
</plist>
"""


def load_plist(path):
    with open(path, 'rb') as f:
        return plistlib.load(f)


def save_plist(path, data, fmt=plistlib.FMT_XML):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        plistlib.dump(data, f, fmt=fmt)


def ensure_dslocal(root):
    """Ensure /private/var/db/dslocal/nodes/Default has system users and groups."""
    d = os.path.join(root, 'private/var/db/dslocal/nodes/Default')
    for sub in ('users', 'groups', 'config', 'aliases', 'computers', 'networks'):
        os.makedirs(os.path.join(d, sub), exist_ok=True)
    users_dir = os.path.join(d, 'users')
    groups_dir = os.path.join(d, 'groups')

    existing_users = [f for f in os.listdir(users_dir) if f.endswith('.plist')]
    existing_groups = [f for f in os.listdir(groups_dir) if f.endswith('.plist')]
    if len(existing_users) >= 10 and len(existing_groups) >= 10:
        print(f'postprocess: dslocal already populated ({len(existing_users)} users, {len(existing_groups)} groups)')
        return

    # Fallback: synthesize dslocal records from /private/etc/passwd and /private/etc/group
    passwd_path = os.path.join(root, 'private/etc/passwd')
    group_path = os.path.join(root, 'private/etc/group')
    sysusers = set()
    if os.path.isfile(passwd_path):
        with open(passwd_path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split(':')
                if len(parts) < 7:
                    continue
                name, _, uid_s, gid_s, gecos, home, shell = parts[:7]
                try:
                    uid = int(uid_s)
                except ValueError:
                    continue
                if not name.startswith('_') and uid >= 500:
                    continue
                sysusers.add(name)
                up = os.path.join(users_dir, f'{name}.plist')
                if not os.path.exists(up):
                    save_plist(up, {
                        'name': [name],
                        'uid': [uid_s],
                        'gid': [gid_s],
                        'home': [home],
                        'shell': [shell],
                        'realname': [gecos or name],
                        'generateduid': [str(uuid.uuid5(uuid.NAMESPACE_DNS, f'user.{name}.local')).upper()],
                    })
    if os.path.isfile(group_path):
        with open(group_path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split(':')
                if len(parts) < 4:
                    continue
                name, _, gid_s, members_s = parts[:4]
                gp = os.path.join(groups_dir, f'{name}.plist')
                if not os.path.exists(gp):
                    rec = {
                        'name': [name],
                        'gid': [gid_s],
                        'generateduid': [str(uuid.uuid5(uuid.NAMESPACE_DNS, f'group.{name}.local')).upper()],
                    }
                    members = [m for m in members_s.split(',') if m and m in sysusers]
                    if members:
                        rec['users'] = members
                    save_plist(gp, rec)
    os.chmod(d, 0o700)
    print(f'postprocess: synthesized dslocal ({len(os.listdir(users_dir))} users, {len(os.listdir(groups_dir))} groups)')


def setup_master_passwd_and_homes(root, owners_lines):
    passwd_path = os.path.join(root, 'private/etc/passwd')
    master_path = os.path.join(root, 'private/etc/master.passwd')
    if not os.path.isfile(master_path) and os.path.isfile(passwd_path):
        out = []
        with open(passwd_path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.rstrip('\n')
                if not line or line.startswith('#'):
                    continue
                p = line.split(':')
                if len(p) >= 7:
                    out.append(f'{p[0]}:*:{p[2]}:{p[3]}::0:0:{p[4]}:{p[5]}:{p[6]}\n')
        with open(master_path, 'w', encoding='utf-8') as f:
            f.writelines(out)
        os.chmod(master_path, 0o600)

    # Create missing system account home directories
    homes_created = 0
    if os.path.isfile(passwd_path):
        seen = set()
        with open(passwd_path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                p = line.split(':')
                if len(p) < 7 or not p[5].startswith('/'):
                    continue
                h = p[5]
                if h in ('/', '/var/empty', '/var/root') or h.startswith('/dev/') or h.startswith('/Users/'):
                    continue
                if h.startswith('/var/'):
                    h = '/private' + h
                if h in seen:
                    continue
                seen.add(h)
                dst = os.path.join(root, h.lstrip('/'))
                if not os.path.lexists(dst):
                    os.makedirs(dst, exist_ok=True)
                    os.chmod(dst, 0o755)
                    homes_created += 1
                    try:
                        uid, gid = int(p[2]), int(p[3])
                        if uid != 0 or gid != 0:
                            owners_lines.append(f'{uid} {gid} 0755 - {h}')
                    except ValueError:
                        pass
    print(f'postprocess: created {homes_created} missing system account home dirs')


def set_aside_missing_jobs(root, subdir, profile):
    job_dir = os.path.join(root, 'System/Library', subdir)
    miss_dir = os.path.join(root, 'System/Library', f'{subdir}-missing')
    os.makedirs(miss_dir, exist_ok=True)
    moved = 0
    if os.path.isdir(job_dir):
        for name in sorted(os.listdir(job_dir)):
            if not name.endswith('.plist'):
                continue
            path = os.path.join(job_dir, name)
            if not os.path.isfile(path):
                continue
            try:
                pl = load_plist(path)
            except Exception:
                continue
            prog = pl.get('Program')
            if not prog:
                pa = pl.get('ProgramArguments')
                if isinstance(pa, list) and pa:
                    prog = pa[0]
            if isinstance(prog, str) and prog.startswith('/'):
                target = os.path.join(root, prog.lstrip('/'))
                if not os.path.lexists(target):
                    shutil.move(path, os.path.join(miss_dir, name))
                    moved += 1
    if subdir == 'LaunchDaemons' and profile != 'full':
        ws = os.path.join(job_dir, 'com.apple.WindowServer.plist')
        if os.path.lexists(ws):
            shutil.move(ws, os.path.join(miss_dir, 'com.apple.WindowServer.plist'))
            moved += 1
    print(f'postprocess: {moved} {subdir} jobs set aside ({subdir}-missing)')


def setup_desktop_user(root, owners_lines, name='xnu', password='xnu', uid=501, gid=20):
    d = os.path.join(root, 'private/var/db/dslocal/nodes/Default')
    guid = str(uuid.uuid4()).upper()
    salt = os.urandom(32)
    entropy = hashlib.pbkdf2_hmac('sha512', password.encode('utf-8'), salt, 1000, dklen=128)
    shadow_bin = plistlib.dumps({
        'SALTED-SHA512-PBKDF2': {
            'entropy': entropy,
            'iterations': 1000,
            'salt': salt,
        }
    }, fmt=plistlib.FMT_BINARY)
    user_plist = os.path.join(d, 'users', f'{name}.plist')
    save_plist(user_plist, {
        'name': [name],
        'realname': [name],
        'uid': [str(uid)],
        'gid': [str(gid)],
        'home': [f'/Users/{name}'],
        'shell': ['/bin/zsh'],
        'generateduid': [guid],
        'authentication_authority': [';ShadowHash;HASHLIST:<SALTED-SHA512-PBKDF2>'],
        'passwd': ['********'],
        'ShadowHashData': [shadow_bin],
    })
    os.chmod(user_plist, 0o600)

    for grp in ('admin', 'staff'):
        gp = os.path.join(d, 'groups', f'{grp}.plist')
        if not os.path.isfile(gp):
            continue
        pl = load_plist(gp)
        users = list(pl.get('users', []))
        if name not in users:
            users.insert(0, name)
        pl['users'] = users
        gm = list(pl.get('groupmembers', []))
        if guid not in gm:
            gm.insert(0, guid)
        pl['groupmembers'] = gm
        save_plist(gp, pl)

    for sub in (f'Users/{name}/Library/Preferences', f'Users/{name}/Desktop', f'Users/{name}/Documents', 'Library/Preferences', 'Library/Managed Preferences'):
        os.makedirs(os.path.join(root, sub), exist_ok=True)

    # loginwindow autologin + /etc/kcpassword
    lw_path = os.path.join(root, 'Library/Preferences/com.apple.loginwindow.plist')
    lw = load_plist(lw_path) if os.path.isfile(lw_path) else {}
    lw['autoLoginUser'] = name
    lw['autoLoginUserUID'] = uid
    save_plist(lw_path, lw)

    xor_key = [0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F]
    pb = password.encode('utf-8')
    n = len(pb) + 1
    if n % 12:
        n += 12 - (n % 12)
    kc = bytes(((pb[i] if i < len(pb) else 0) ^ xor_key[i % len(xor_key)]) for i in range(n))
    kc_path = os.path.join(root, 'private/etc/kcpassword')
    with open(kc_path, 'wb') as f:
        f.write(kc)
    os.chmod(kc_path, 0o600)

    open(os.path.join(root, 'private/var/db/.AppleSetupDone'), 'wb').close()

    # Setup Assistant skips
    sv = load_plist(os.path.join(root, 'System/Library/CoreServices/SystemVersion.plist'))
    ver = sv['ProductVersion']
    build = sv['ProductBuildVersion']
    sa = {}
    for k in ('DidSeeCloudSetup', 'DidSeeSiriSetup', 'DidSeePrivacy', 'DidSeeTouchIDSetup',
              'DidSeeScreenTime', 'DidSeeAppearanceSetup', 'DidSeeAccessibility',
              'DidSeeActivationLock', 'DidSeeTermsOfAddress', 'DidSeeApplePaySetup'):
        sa[k] = True
    for k in ('Cloud', 'Diagnostics', 'Intelligence', 'Siri', 'Sync', 'AgeRangeSelection', 'NewFeatures', 'StorageServices'):
        sa[f'LastSeen{k}ProductVersion'] = ver
    for k in ('LastSeenBuddyBuildVersion', 'LastPreLoginTasksPerformedBuild', 'PreviousBuildVersion', 'InitialSetupBuildVersion'):
        sa[k] = build
    for k in ('LastPreLoginTasksPerformedVersion', 'PreviousSystemVersion', 'InitialSetupProductVersion', 'LastLaunchedMiniBuddyForStorageServicesVersion'):
        sa[k] = ver
    sa['MiniBuddyShouldLaunchToResumeSetup'] = False
    sa['SkipFirstLoginOptimization'] = True
    save_plist(os.path.join(root, f'Users/{name}/Library/Preferences/com.apple.SetupAssistant.plist'), sa)

    sa_m = {k: True for k in (
        'SkipCloudSetup', 'SkipSiriSetup', 'SkipPrivacySetup', 'SkipiCloudStorageSetup',
        'SkipTrueTone', 'SkipAppearance', 'SkipTouchIDSetup', 'SkipScreenTime',
        'SkipAccessibility', 'SkipUnlockWithWatch',
    )}
    save_plist(os.path.join(root, 'Library/Managed Preferences/com.apple.SetupAssistant.managed.plist'), sa_m)

    # Virtual ANSI keyboard type
    save_plist(os.path.join(root, 'Library/Preferences/com.apple.keyboardtype.plist'), {
        'keyboardtype': {'1-1575-33': 40, '1-1575-0': 40}
    })

    # Disable idle screen saver / lock
    ss = {'idleTime': 0, 'loginWindowIdleTime': 0, 'askForPassword': 0, 'askForPasswordDelay': 0}
    for rel in ('Library/Managed Preferences/com.apple.screensaver.plist',
                'Library/Preferences/com.apple.screensaver.plist',
                f'Users/{name}/Library/Preferences/com.apple.screensaver.plist'):
        save_plist(os.path.join(root, rel), ss)

    # Disable display/system/disk sleep
    pm_path = os.path.join(root, 'Library/Preferences/com.apple.PowerManagement.plist')
    pm = load_plist(pm_path) if os.path.isfile(pm_path) else {}
    for src in ('AC Power', 'Battery Power', 'UPS Power'):
        sec = dict(pm.get(src, {}))
        sec['Display Sleep Timer'] = 0
        sec['System Sleep Timer'] = 0
        sec['Disk Sleep Timer'] = 0
        pm[src] = sec
    save_plist(pm_path, pm)

    owners_lines.append(f'{uid} {gid} - R /Users/{name}')
    print(f'postprocess: desktop user {name} (uid {uid}, admin, autologin) configured')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('root', help='Extracted macOS root directory')
    ap.add_argument('--profile', default='full', choices=('cli', 'full'))
    ap.add_argument('--gpu-bundle', help='Path to verified XnuCpuMetal-bundle.tar.gz')
    ap.add_argument('--od-shim', help='Path to od-nullsafe-lock.dylib')
    ap.add_argument('--owners-in', help='Optional raw owners file from apfs-extract')
    args = ap.parse_args()

    root = os.path.abspath(args.root)
    owners_lines = ['# uid gid mode|- R|- path: not plain root\'s (make-disk-ipsw; host/hfs-rootown.mjs)']
    if args.owners_in and os.path.isfile(args.owners_in):
        seen_o = set()
        with open(args.owners_in, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#') and line not in seen_o:
                    seen_o.add(line)
                    owners_lines.append(line)

    # 1. dslocal + master.passwd + system homes
    ensure_dslocal(root)
    setup_master_passwd_and_homes(root, owners_lines)

    # 2. Stand-ins for applekeystored and watchdogd
    true_bin = os.path.join(root, 'usr/bin/true')
    for n in ('applekeystored', 'watchdogd'):
        p = os.path.join(root, 'usr/libexec', n)
        if os.path.lexists(p) and not os.path.lexists(p + '.apple'):
            shutil.move(p, p + '.apple')
        shutil.copy2(true_bin, p)

    # 3. Console daemon plist
    ld_dir = os.path.join(root, 'System/Library/LaunchDaemons')
    os.makedirs(ld_dir, exist_ok=True)
    with open(os.path.join(ld_dir, 'org.xnu-wasm.console.plist'), 'wb') as f:
        f.write(CONSOLE_PLIST)

    # 4. InterfaceNamer timeouts
    in_plist = os.path.join(root, 'System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist')
    if os.path.isfile(in_plist):
        pl = load_plist(in_plist)
        pl['WaitStackTimeout'] = 1.0
        pl['WaitQuietTimeout'] = 5.0
        save_plist(in_plist, pl)

    # 5. LaunchAgents / LaunchDaemons missing programs
    set_aside_missing_jobs(root, 'LaunchAgents', args.profile)
    set_aside_missing_jobs(root, 'LaunchDaemons', args.profile)

    # 6. disabled.plist overrides (vm_no_answer_labels + vm_failing_labels)
    save_plist(os.path.join(root, 'private/var/db/com.apple.xpc.launchd/disabled.plist'), {
        'com.apple.applekeystored': True,
        'com.apple.mobileactivationd': True,
        'com.apple.security.cryptexd': True,
    })

    # 7. Host GPU Metal bundle (full profile)
    if args.profile == 'full' and args.gpu_bundle:
        gb_dir = os.path.join(root, 'Library/GPUBundles')
        os.makedirs(gb_dir, exist_ok=True)
        shutil.rmtree(os.path.join(gb_dir, 'XnuCpuMetal.bundle'), ignore_errors=True)
        with tarfile.open(args.gpu_bundle, 'r:gz') as tf:
            tf.extractall(gb_dir)
        ws_plist = os.path.join(root, 'System/Library/LaunchDaemons/com.apple.WindowServer.plist')
        if os.path.isfile(ws_plist):
            pl = load_plist(ws_plist)
            env = dict(pl.get('EnvironmentVariables', {}))
            env['CA_DISABLE_GENERIC_SHADERS'] = '1'
            pl['EnvironmentVariables'] = env
            save_plist(ws_plist, pl)
        print('postprocess: installed XnuCpuMetal.bundle and WindowServer env')

    # 8. opendirectoryd NULL-lock interposer
    od_plist = os.path.join(root, 'System/Library/LaunchDaemons/com.apple.opendirectoryd.plist')
    if args.od_shim and os.path.isfile(args.od_shim) and os.path.isfile(od_plist):
        dst_shim = os.path.join(root, 'usr/local/lib/od-nullsafe-lock.dylib')
        os.makedirs(os.path.dirname(dst_shim), exist_ok=True)
        shutil.copy2(args.od_shim, dst_shim)
        os.chmod(dst_shim, 0o755)
        pl = load_plist(od_plist)
        env = dict(pl.get('EnvironmentVariables', {}))
        env['DYLD_INSERT_LIBRARIES'] = '/usr/local/lib/od-nullsafe-lock.dylib'
        pl['EnvironmentVariables'] = env
        save_plist(od_plist, pl)
        print('postprocess: installed opendirectoryd NULL-lock interposer')

    # 9. Desktop user (full profile)
    if args.profile == 'full':
        setup_desktop_user(root, owners_lines)

    # 10. Write xnu-wasm-owners
    owners_out = os.path.join(root, 'System/Library/xnu-wasm/xnu-wasm-owners')
    os.makedirs(os.path.dirname(owners_out), exist_ok=True)
    with open(owners_out, 'w', encoding='utf-8') as f:
        for line in owners_lines:
            f.write(line + '\n')
    print(f'postprocess: wrote {len(owners_lines) - 1} owner rules to xnu-wasm-owners')

    # 11. Write .xnu-wasm-source (matches sw_vers output)
    sv = load_plist(os.path.join(root, 'System/Library/CoreServices/SystemVersion.plist'))
    with open(os.path.join(root, '.xnu-wasm-source'), 'w', encoding='utf-8') as f:
        f.write(f"ProductName:\t\t{sv.get('ProductName', 'macOS')}\n")
        f.write(f"ProductVersion:\t\t{sv.get('ProductVersion', '')}\n")
        f.write(f"BuildVersion:\t\t{sv.get('ProductBuildVersion', '')}\n")


if __name__ == '__main__':
    main()
