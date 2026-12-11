#!/bin/bash
# Make the disk image xnu-metal-unkernel boots, from this Mac's own macOS, in one command:
#
#   curl -fsSL <site>/make-disk.sh | bash
#   curl -fsSL <site>/make-disk.sh | bash -s -- --ssh <host-or-alias> [cli|dev|full]
#
# With --ssh HOST (or XNU_WASM_SSH=HOST, or HOST:/remote/dir), files stream
# directly from this Mac over SSH to HOST (Linux or macOS) with < 20 MB of
# local temp space, so Macs with low free disk space can build the image.
#
# It runs as you: no administrator password, no Full Disk Access. System files
# are readable by every user (SIP protects writing them, not reading them).
# It copies the system pieces programs need (dyld and its shared cache,
# launchd, the command-line tools, /usr) into a case-sensitive HFS+ image and
# leaves it on the Desktop as "Upload me to <site>.dmg" (or on HOST when
# --ssh is used). Opening that file in the site reads it locally; nothing
# leaves this computer unless --ssh is set.
#
# Status: works (2026-11-29, macOS 26.6.2: cli profile in ~1 min, 2.5 GB
# UDZO; no macOS prompts when run from a terminal that already has access).
# The site inflates it into OPFS (host/udif.mjs) and makes the files
# root:wheel (host/hfs-rootown.mjs).
#
# Notes:
# - plain cp, not ditto: ditto copies SIP's "restricted" file flag, which only
#   root may set, and fails ("Operation not permitted").
# - the files end up owned by you; the site makes them root's when it imports
#   the image (macOS system files are root:wheel).
# - UDZO (zlib) so the browser can inflate it with its built-in
#   DecompressionStream, no decompressor of ours.
set -euo pipefail
SITE=${XNU_WASM_SITE:-xnu-metal-unkernel}
if [ -n "${XNU_WASM_ASSET_HOST:-}" ]; then
	ASSET_HOST=$XNU_WASM_ASSET_HOST
else
	case "$SITE" in
	*.*) ASSET_HOST=$SITE ;;
	*) ASSET_HOST=xnu-metal-unkernel.lucasgelfond.online ;;
	esac
fi
PROFILE=
PROFILE_SET=0
SSH_TARGET=${XNU_WASM_SSH:-}
SSH_DIR=${XNU_WASM_SSH_DIR:-}
SSH_COMPRESS=${XNU_WASM_SSH_COMPRESS:-1}
OUT_OPT=${XNU_WASM_OUT:-}

usage() {
	cat <<'EOF'
Usage: make-disk.sh [options] [cli|dev|full]

Options:
  -s, --ssh HOST[:DIR]   Build the disk image remotely over SSH on HOST
                         (accepts any ~/.ssh/config alias or user@host;
                         optional :DIR sets the remote work/output dir,
                         default ~/xnu-wasm-disk). Uses < 20 MB on this Mac.
      --ssh-dir DIR      Remote directory on HOST (default: ~/xnu-wasm-disk)
  -o, --out PATH         Output .dmg path (local, or on HOST with --ssh)
  -p, --profile NAME     Profile: cli (default), dev, or full
  -y, --yes              Skip interactive prompts
  -h, --help             Show this help

Environment variables:
  XNU_WASM_SSH           Same as --ssh
  XNU_WASM_SSH_DIR       Same as --ssh-dir
  XNU_WASM_SSH_COMPRESS  1 (default, gzip -1 over SSH) or 0 (uncompressed)
  XNU_WASM_OUT           Same as --out
  XNU_WASM_SIZE          Volume size (default: 16g, full: 40g)
  XNU_WASM_YES           1 to skip prompts
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
	-s|--ssh)
		[ $# -ge 2 ] || { echo "make-disk: $1 requires a host or SSH alias" >&2; exit 1; }
		SSH_TARGET=$2; shift 2 ;;
	--ssh=*)
		SSH_TARGET=${1#*=}; shift ;;
	--ssh-dir)
		[ $# -ge 2 ] || { echo "make-disk: $1 requires a directory" >&2; exit 1; }
		SSH_DIR=$2; shift 2 ;;
	--ssh-dir=*)
		SSH_DIR=${1#*=}; shift ;;
	-o|--out)
		[ $# -ge 2 ] || { echo "make-disk: $1 requires a path" >&2; exit 1; }
		OUT_OPT=$2; shift 2 ;;
	--out=*)
		OUT_OPT=${1#*=}; shift ;;
	-p|--profile)
		[ $# -ge 2 ] || { echo "make-disk: $1 requires a profile (cli, dev, full)" >&2; exit 1; }
		PROFILE=$2; PROFILE_SET=1; shift 2 ;;
	--profile=*)
		PROFILE=${1#*=}; PROFILE_SET=1; shift ;;
	-y|--yes)
		XNU_WASM_YES=1; shift ;;
	-h|--help)
		usage; exit 0 ;;
	cli|dev|full)
		PROFILE=$1; PROFILE_SET=1; shift ;;
	*)
		echo "make-disk: unknown argument: $1 (try --help)" >&2; exit 1 ;;
	esac
done
PROFILE=${PROFILE:-cli}          # cli: no frameworks' resources (smaller); full: with them;
                                 # dev: cli + the Command Line Tools (clang, git, python3), if installed
# XNU_WASM_SIZE: the volume size (default 16g, full 40g: it uses about 20, and HFS warns below 3 GiB free ("hfs: set VeryLowDisk" at 24g); cli uses ~7.5 GB). The site
# expands the image to a disk of that size in browser storage.
OUT=${OUT_OPT:-$HOME/Desktop/Upload me to $SITE.dmg}
CACHE=/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "make-disk: needs an Apple silicon Mac" >&2; exit 1; }
ls "$CACHE"/dyld_shared_cache_arm64e >/dev/null || { echo "make-disk: no shared cache at $CACHE" >&2; exit 1; }

# Everything is asked here, before any work (curl | bash: stdin is this
# script, so answers come from the terminal). XNU_WASM_YES=1, a profile
# argument or no terminal: no questions, the defaults.
if [ "$PROFILE_SET" = 0 ] && [ -z "${XNU_WASM_YES:-}" ] && { : </dev/tty; } 2>/dev/null; then
	echo "xnu-metal-unkernel: build a disk image of this Mac's macOS to boot in the browser."
	echo "  1) standard: the command line, network tools, launchd and system daemons"
	if [ -d /Library/Developer/CommandLineTools ]; then
		echo "  2) developer: standard + the Command Line Tools (clang, git, python3)"
	fi
	printf "Which? [1] "; read -r answer </dev/tty || answer=
	case "$answer" in 2) PROFILE=dev ;; *) PROFILE=cli ;; esac
fi
need_gb=$([ "$PROFILE" = dev ] && echo 30 || { [ "$PROFILE" = full ] && echo 46 || echo 20; })   # full: about 20 GB on the volume
if [ -z "$SSH_TARGET" ]; then
	free_gb=$(df -g "${TMPDIR:-/tmp}" | awk 'NR==2 {print $4}')
	if [ "${free_gb:-0}" -lt "$need_gb" ]; then
		if [ -z "${XNU_WASM_YES:-}" ] && { : </dev/tty; } 2>/dev/null; then
			echo "make-disk: needs about $need_gb GB free locally (has ${free_gb} GB)."
			printf "Enter an SSH host/alias to build remotely instead (blank to cancel): "
			read -r SSH_TARGET </dev/tty || SSH_TARGET=
			if [ -z "$SSH_TARGET" ]; then
				echo "Nothing done."; exit 1
			fi
		else
			echo "make-disk: needs about $need_gb GB free while it works (has ${free_gb} GB); pass --ssh <host> to build remotely" >&2; exit 1
		fi
	fi
fi

SSH_HOST=
if [ -n "$SSH_TARGET" ]; then
	case "$SSH_TARGET" in
	\[*\]:*)
		SSH_HOST=${SSH_TARGET%]:*}]
		[ -z "$SSH_DIR" ] && SSH_DIR=${SSH_TARGET##*\]:} ;;
	*:*)
		SSH_HOST=${SSH_TARGET%%:*}
		[ -z "$SSH_DIR" ] && SSH_DIR=${SSH_TARGET#*:} ;;
	*)
		SSH_HOST=$SSH_TARGET ;;
	esac
	[ -z "$SSH_DIR" ] && SSH_DIR='~/xnu-wasm-disk'
fi

if [ -z "${XNU_WASM_YES:-}" ] && { : </dev/tty; } 2>/dev/null; then
	if [ -n "$SSH_HOST" ]; then
		echo "It will stream this Mac's system files over SSH to \"$SSH_HOST\" (dir: $SSH_DIR, profile $PROFILE; < 20 MB used locally)."
	else
		echo "It will write \"$OUT\" (profile $PROFILE; ~3-5 GB; a few minutes; no password needed)."
	fi
	printf "Go ahead? [Y/n] "; read -r answer </dev/tty || answer=
	case "$answer" in [nN]*) echo "Nothing done."; exit 0 ;; esac
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/xnu-wasm-disk.XXXXXX")
IMG=$WORK/root.sparseimage
MNT=
SSH_CTL=
REMOTE_WORK=
REMOTE_MNT=
rsh() { ssh -n -o ControlPath="$SSH_CTL" -o ControlMaster=no "$SSH_HOST" "$@"; }
rsh_in() { ssh -o ControlPath="$SSH_CTL" -o ControlMaster=no "$SSH_HOST" "$@"; }
cleanup() {
	[ -n "${MNT:-}" ] && hdiutil detach -quiet "$MNT" 2>/dev/null || true
	if [ -n "${SSH_CTL:-}" ] && [ -S "$SSH_CTL" ]; then
		if [ -n "${REMOTE_MNT:-}" ]; then
			rsh "hdiutil detach -quiet $(printf '%q' "$REMOTE_MNT") 2>/dev/null || true" 2>/dev/null || true
		fi
		if [ -n "${REMOTE_WORK:-}" ]; then
			rsh "chmod -R u+w $(printf '%q' "$REMOTE_WORK") 2>/dev/null || true; rm -rf $(printf '%q' "$REMOTE_WORK")" 2>/dev/null || true
		fi
		ssh -o ControlPath="$SSH_CTL" -O exit "$SSH_HOST" 2>/dev/null || true
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT

echo "make-disk: $(sw_vers -productName) $(sw_vers -productVersion) ($(sw_vers -buildVersion)), profile $PROFILE${SSH_HOST:+, remote SSH: $SSH_HOST}"

VOL_SIZE=${XNU_WASM_SIZE:-$([ "$PROFILE" = full ] && echo 40g || echo 16g)}
if [ -n "$SSH_HOST" ]; then
	SSH_CTL="$WORK/ssh.sock"
	echo "make-disk: connecting to $SSH_HOST"
	ssh -o ControlMaster=yes -o ControlPath="$SSH_CTL" -o ControlPersist=600 -o ServerAliveInterval=30 -fN "$SSH_HOST"
	# Probe remote OS, expand remote dir, check free space and required tools
	rsh_in "sh -s -- $(printf '%q' "$SSH_DIR") $(printf '%q' "$need_gb")" > "$WORK/probe.out" <<'REMOTE_PROBE'
set -eu
dir=$1; need=$2
case "$dir" in
"~") dir=$HOME ;;
"~/"*) dir="$HOME/${dir#~/}" ;;
esac
mkdir -p "$dir"
os=$(uname -s)
free_gb=$(df -Pk "$dir" | awk 'NR==2 {print int($4 / 1048576)}')
if [ "${free_gb:-0}" -lt "$need" ]; then
	echo "ERR:remote host needs about $need GB free in $dir (has ${free_gb} GB)"
	exit 0
fi
command -v tar >/dev/null 2>&1 || { echo "ERR:remote host lacks tar"; exit 0; }
command -v perl >/dev/null 2>&1 || { echo "ERR:remote host lacks perl"; exit 0; }
if [ "$os" = Darwin ]; then
	command -v hdiutil >/dev/null 2>&1 || { echo "ERR:remote macOS host lacks hdiutil"; exit 0; }
elif [ "$os" = Linux ]; then
	command -v python3 >/dev/null 2>&1 || { echo "ERR:remote Linux host lacks python3"; exit 0; }
else
	echo "ERR:unsupported remote OS: $os"
	exit 0
fi
rw=$(mktemp -d "$dir/work.XXXXXX")
printf 'OK\t%s\t%s\t%s\t%s\n' "$os" "$dir" "$rw" "$free_gb"
REMOTE_PROBE
	probe=$(cat "$WORK/probe.out")
	case "$probe" in
	ERR:*) echo "make-disk: ${probe#ERR:}" >&2; exit 1 ;;
	OK*)
		IFS=$'\t' read -r _ REMOTE_OS REMOTE_DIR REMOTE_WORK REMOTE_FREE <<< "$probe" ;;
	*) echo "make-disk: failed to probe remote host $SSH_HOST" >&2; exit 1 ;;
	esac
	if [ -n "$OUT_OPT" ]; then
		REMOTE_OUT=$OUT_OPT
	else
		REMOTE_OUT="$REMOTE_DIR/Upload me to $SITE.dmg"
	fi
	echo "make-disk: remote $SSH_HOST ($REMOTE_OS, ${REMOTE_FREE} GB free in $REMOTE_DIR)"
	if [ "$REMOTE_OS" = Darwin ]; then
		REMOTE_IMG="$REMOTE_WORK/root.sparseimage"
		rsh_in "sh -s -- $(printf '%q' "$VOL_SIZE") $(printf '%q' "$REMOTE_WORK")" > "$WORK/rmnt.out" <<'REMOTE_HDI'
set -eu
hdiutil create -quiet -size "$1" -type SPARSE -fs "Case-sensitive Journaled HFS+" -volname xnuroot "$2/root"
hdiutil attach -nobrowse -noverify -noautoopen "$2/root.sparseimage" | awk -F'\t' '/Apple_HFS/ {print $NF}'
REMOTE_HDI
		REMOTE_MNT=$(cat "$WORK/rmnt.out")
		[ -n "$REMOTE_MNT" ] || { echo "make-disk: failed to attach sparseimage on $SSH_HOST" >&2; exit 1; }
		REMOTE_ROOT=$REMOTE_MNT
	else
		REMOTE_ROOT="$REMOTE_WORK/root"
		rsh "mkdir -p $(printf '%q' "$REMOTE_ROOT")"
	fi
	MNT="$WORK/overlay"
	mkdir -p "$MNT"
	echo "make-disk: streaming to $SSH_HOST:$REMOTE_ROOT"
else
	hdiutil create -quiet -size "$VOL_SIZE" -type SPARSE -fs "Case-sensitive Journaled HFS+" -volname xnuroot "$WORK/root"
	MNT=$(hdiutil attach -nobrowse -noverify -noautoopen "$IMG" | awk -F'\t' '/Apple_HFS/ {print $NF}')
	echo "make-disk: building in $MNT"
fi

ssh_extract() {  # ssh_extract REMOTE_DEST_DIR: receive tar stream from stdin into REMOTE_DEST_DIR
	local dest=$1
	local tar_flags="-xf -"
	[ "$REMOTE_OS" = Darwin ] && tar_flags="-x --no-mac-metadata -f -"
	if [ "$SSH_COMPRESS" = 1 ]; then
		gzip -1 | rsh_in "mkdir -p $(printf '%q' "$dest") && gzip -d | tar $tar_flags -C $(printf '%q' "$dest")"
	else
		rsh_in "mkdir -p $(printf '%q' "$dest") && tar $tar_flags -C $(printf '%q' "$dest")"
	fi
}

remote_copy_batch() {  # remote_copy_batch SRC...: stream paths relative to / directly over SSH
	local rels=() p
	for p in "$@"; do
		if [ -e "$p" ] || [ -L "$p" ]; then
			rels+=("${p#/}")
		else
			echo "  skip (missing) $p"
		fi
	done
	[ "${#rels[@]}" -gt 0 ] || return 0
	( cd / && COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - "${rels[@]}" 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT"
}

copy() {  # copy SRC [DST]: a file or a tree, symlinks kept, errors on single files reported, not fatal
	local src=$1 dst=${2:-$1}
	[ -e "$src" ] || [ -L "$src" ] || { echo "  skip (missing) $src"; return 0; }
	if [ -n "$SSH_HOST" ]; then
		if [ "$src" = "$dst" ]; then
			remote_copy_batch "$src"
		elif [ -d "$src" ] && [ ! -L "$src" ]; then
			( cd "$src" && COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - . 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT$dst"
		else
			( cd "$(dirname "$src")" && COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - "$(basename "$src")" 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT$(dirname "$dst")"
		fi
		return 0
	fi
	if [ -d "$src" ] && [ ! -L "$src" ]; then
		# trailing slash: BSD cp copies the contents (into an existing dir it would nest src)
		mkdir -p "$MNT$dst"
		cp -R "$src/" "$MNT$dst/" 2>>"$WORK/copy-errors.txt" || true
	else
		mkdir -p "$MNT$(dirname "$dst")"
		cp -R "$src" "$MNT$dst" 2>>"$WORK/copy-errors.txt" || true
	fi
}

if [ -n "$SSH_HOST" ]; then
	rsh_in "sh -s -- $(printf '%q' "$REMOTE_ROOT")" <<'REMOTE_INIT'
set -eu
R=$1
mkdir -p "$R/dev" "$R/tmp" "$R/private/var/tmp" "$R/private/var/empty" "$R/private/var/db" \
	"$R/private/var/log/com.apple.xpc.launchd" "$R/private/var/folders" \
	"$R/Library/Preferences" "$R/System/Library/dyld" "$R/Users" "$R/Volumes" "$R/cores"
ln -sfn private/etc "$R/etc"
ln -sfn private/var "$R/var"
chmod 1777 "$R/tmp" "$R/private/var/tmp"
REMOTE_INIT
else
	mkdir -p "$MNT"/{dev,tmp,private/var/tmp,private/var/empty,private/var/db,private/var/log/com.apple.xpc.launchd,private/var/folders,Library/Preferences,System/Library/dyld,Users,Volumes,cores}
	ln -s private/etc "$MNT/etc"; ln -s private/var "$MNT/var"
	chmod 1777 "$MNT/tmp" "$MNT/private/var/tmp"
fi

echo "make-disk: dyld shared cache (arm64e)"
if [ -n "$SSH_HOST" ]; then
	( cd "$CACHE" && COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - dyld_shared_cache_arm64e* 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT/System/Library/dyld"
else
	for f in "$CACHE"/dyld_shared_cache_arm64e*; do cp "$f" "$MNT/System/Library/dyld/"; done
fi
# the OS cryptex's files outside the shared cache (~9 MB: e.g.
# /usr/lib/libLaunchServicesSupport.dylib, which loginwindow links): dyld looks
# for them under /System/Cryptexes/OS
if [ -n "$SSH_HOST" ]; then
	( cd "${CACHE%/System/Library/dyld}" && find usr System -path System/Library/dyld -prune -o \( -type f -o -type l \) -print 2>/dev/null \
		| COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - -T - 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT/System/Cryptexes/OS"
else
	( cd "${CACHE%/System/Library/dyld}" && find usr System -path System/Library/dyld -prune -o \( -type f -o -type l \) -print 2>/dev/null \
		| tar -c --no-mac-metadata -f - -T - 2>/dev/null | { mkdir -p "$MNT/System/Cryptexes/OS"; tar -x --no-mac-metadata -f - -C "$MNT/System/Cryptexes/OS"; } 2>>"$WORK/copy-errors.txt" ) || true
fi
echo "make-disk: dyld, launchd, command-line tools, /usr"
if [ -n "$SSH_HOST" ]; then
	remote_copy_batch /sbin /bin /usr/bin /usr/sbin /usr/lib /usr/libexec /usr/share /usr/standalone /private/etc /private/var/db/timezone
else
	for p in /sbin /bin /usr/bin /usr/sbin /usr/lib /usr/libexec /usr/share /usr/standalone /private/etc /private/var/db/timezone; do
		copy "$p"
	done
fi
# what boot tasks and daemons reach through /System/Library (e.g. /sbin/fsck_hfs
# is a symlink into Filesystems/hfs.fs; LaunchDaemons name CoreServices binaries)
# (crash-loopers: Spotlight = mds's importers, without them "Couldn't initialize
# default schema!" and a brk; Accounts, Services, HIDPlugins: accountsd's
# plug-ins, NSServices, hidd's/WindowServer's HID plug-ins; ~27 MB together)
SYSLIB_MAIN=(LaunchDaemons LaunchAgents CoreServices Filesystems Sandbox Security Preferences UserEventPlugins Perl OpenSSL Displays OpenDirectory Keychains Spotlight Accounts Services HIDPlugins)
if [ -n "$SSH_HOST" ]; then
	syslib_paths=()
	for p in "${SYSLIB_MAIN[@]}"; do syslib_paths+=("/System/Library/$p"); done
	for d in /System/Library/*/; do
		d=${d%/}
		[ -L "$d" ] && continue
		skip=0
		for p in "${SYSLIB_MAIN[@]}"; do [ "$d" = "/System/Library/$p" ] && skip=1 && break; done
		[ "$skip" = 1 ] && continue
		kb=$(du -sk "$d" 2>/dev/null | cut -f1 || true)
		if [ "${kb:-0}" -lt 4096 ]; then syslib_paths+=("$d"); fi
	done
	remote_copy_batch "${syslib_paths[@]}"
else
	for p in "${SYSLIB_MAIN[@]}"; do
		copy "/System/Library/$p"
	done
	# and every small one (< 4 MiB each, ~60 MiB in all): daemons' plug-ins and
	# data, e.g. SystemConfiguration (configd's plug-ins: IPConfiguration's DHCP,
	# IPMonitor's DNS), xpc (launchd.plist), FeatureFlags, DirectoryServices
	for d in /System/Library/*/; do
		d=${d%/}
		[ -L "$d" ] && continue
		kb=$(du -sk "$d" 2>/dev/null | cut -f1 || true)
		if [ "${kb:-0}" -lt 4096 ] && [ ! -e "$MNT$d" ]; then copy "$d"; fi
	done
fi
# framework bundles without their code (that is in the dyld shared cache):
# Info.plists and data daemons look up through their bundle (configuration
# files, sandbox profiles, certificates; no localizations), and the bundles'
# symlinks (Versions/Current, Resources) so the layout resolves. ~100 MiB.
# (*.db, *.mds, *.mdsinfo: Security.framework's prebuilt MDS databases;
# without them securityd aborts at start: "load cssm failed",
# CSSMERR_DL_DATASTORE_DOESNOT_EXIST.)
# (kernelmanagerd: "Could not find KernelManagement.framework for
# configuration file"; the full profile copies the frameworks whole.)
# and the daemons' own executables that live inside frameworks (fseventsd is
# in CoreServices.framework; configd's plug-ins block on it): ~160 MiB
if [ "$PROFILE" != full ]; then
	echo "make-disk: LaunchDaemons' executables inside frameworks"
	fw_execs=()
	for f in /System/Library/LaunchDaemons/*.plist; do
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		case "$p" in
		/System/Library/Frameworks/*|/System/Library/PrivateFrameworks/*) [ -f "$p" ] && fw_execs+=("$p") ;;
		esac
	done
	if [ -n "$SSH_HOST" ]; then
		[ "${#fw_execs[@]}" -gt 0 ] && remote_copy_batch "${fw_execs[@]}"
	elif [ "${#fw_execs[@]}" -gt 0 ]; then
		for p in "${fw_execs[@]}"; do copy "$p"; done
	fi
	# --- crash-loopers block: frameworks' own executables outside the shared
	# cache: PlugIns bundles (~3 MB; Security's csparser.bundle: without it
	# amfid could not parse a code requirement and crashed on a nil object)
	# and XPC services (~100 MB; e.g. Security's authd.xpc, "Missing
	# executable detected" in launchd's log). Real paths (find does not follow
	# the bundles' symlinks).
	echo "make-disk: frameworks' plug-in and XPC service executables"
	if [ -n "$SSH_HOST" ]; then
		( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks -type f \( -path '*/PlugIns/*.bundle/Contents/MacOS/*' -o -path '*.xpc/Contents/MacOS/*' \) 2>/dev/null \
			| COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - -T - 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT"
	else
		( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks -type f \( -path '*/PlugIns/*.bundle/Contents/MacOS/*' -o -path '*.xpc/Contents/MacOS/*' \) 2>/dev/null \
			| tar -c --no-mac-metadata -f - -T - 2>/dev/null | tar -x --no-mac-metadata -f - -C "$MNT" 2>>"$WORK/copy-errors.txt" ) || true
	fi
	# --- end crash-loopers block
fi
if [ "$PROFILE" != full ]; then
	echo "make-disk: framework bundles (data files only)"
	if [ -n "$SSH_HOST" ]; then
		( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks \( -type l -o -type f -size -512k \( -name '*.plist' -o -name '*.strings' -o -name '*.json' -o -name '*.sb' -o -name '*.xml' -o -name '*.conf' -o -name '*.cer' -o -name '*.der' -o -name '*.pem' -o -name '*.db' -o -name '*.mds' -o -name '*.mdsinfo' \) \) ! -path '*.lproj/*' 2>/dev/null \
			| COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - -T - 2>>"$WORK/copy-errors.txt" || true ) | ssh_extract "$REMOTE_ROOT"
	else
		( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks \( -type l -o -type f -size -512k \( -name '*.plist' -o -name '*.strings' -o -name '*.json' -o -name '*.sb' -o -name '*.xml' -o -name '*.conf' -o -name '*.cer' -o -name '*.der' -o -name '*.pem' -o -name '*.db' -o -name '*.mds' -o -name '*.mdsinfo' \) \) ! -path '*.lproj/*' 2>/dev/null \
			| tar -c --no-mac-metadata -f - -T - 2>/dev/null | tar -x --no-mac-metadata -f - -C "$MNT" 2>>"$WORK/copy-errors.txt" ) || true
	fi
fi
# Frameworks whose real home is outside /System: /System/Library/PrivateFrameworks/
# MobileDevice.framework is a symlink to /Library/Apple/System/Library/
# PrivateFrameworks/MobileDevice.framework (AirTrafficHost, DeviceLink, Mercury
# likewise: ~25 MB). The symlinks come along above; without what they point at
# AMPDeviceDiscoveryAgent died 19 times a boot ("Library not loaded:
# .../MobileDevice.framework/Versions/A/MobileDevice"). The rule is the
# structure, not the names: every framework symlink whose target lies outside
# /System (the OS cryptex's ones are copied above) gets its target copied, and
# so does that directory's whole framework folder, because the programs there
# name each other by absolute path (/usr/libexec/dtfetchsymbolsd links Mercury).
# scripts/check-disk-deps.py verifies the result: every hard dependency of
# every program the image can start is on it or in the shared cache.
ext_fw=()
for l in /System/Library/Frameworks/*.framework /System/Library/PrivateFrameworks/*.framework; do
	[ -L "$l" ] || continue
	t=$(cd -P "$l" 2>/dev/null && pwd) || continue
	case "$t" in /System/*) ;; *) ext_fw+=("$t" "$(dirname "$t")") ;; esac
done
if [ -n "$SSH_HOST" ]; then
	[ "${#ext_fw[@]}" -gt 0 ] && remote_copy_batch "${ext_fw[@]}"
elif [ "${#ext_fw[@]}" -gt 0 ]; then
	for p in "${ext_fw[@]}"; do copy "$p"; done
fi
# The local directory (users and groups) opendirectoryd serves: dslocal itself
# is root-only, so rebuild its system part from what dscl shows any user:
# root, daemon, nobody and the _ service accounts, their groups; no passwords,
# no personal accounts (uid >= 500 is left out, also from group memberships).
make_dslocal() {
	local d="$MNT/private/var/db/dslocal/nodes/Default" xml f name id members
	mkdir -p "$d/users" "$d/groups" "$d/config" "$d/aliases" "$d/computers" "$d/networks"
	local sysusers=" "
	while read -r name id; do
		case "$name" in _*) ;; *) [ "$id" -lt 500 ] 2>/dev/null || continue ;; esac
		xml=$(dscl -plist . -read "/Users/$name" UniqueID PrimaryGroupID NFSHomeDirectory UserShell RealName GeneratedUID 2>/dev/null) || continue
		f="$d/users/$name.plist"
		plutil -create xml1 "$f"
		plutil -insert name -json "[\"$name\"]" "$f"
		for kv in uid:UniqueID gid:PrimaryGroupID home:NFSHomeDirectory shell:UserShell realname:RealName generateduid:GeneratedUID; do
			local v; v=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:${kv#*:}.0" raw -o - - 2>/dev/null) || continue
			plutil -insert "${kv%%:*}" -json "[$(printf '%s' "$v" | plutil -convert json -o - - 2>/dev/null || printf '"%s"' "$v")]" "$f" 2>/dev/null ||
				plutil -insert "${kv%%:*}" -json "[\"$v\"]" "$f"
		done
		sysusers="$sysusers$name "
	done < <(dscl . -list /Users UniqueID)
	while read -r name id; do
		xml=$(dscl -plist . -read "/Groups/$name" PrimaryGroupID GroupMembership GeneratedUID 2>/dev/null) || continue
		f="$d/groups/$name.plist"
		plutil -create xml1 "$f"
		plutil -insert name -json "[\"$name\"]" "$f"
		plutil -insert gid -json "[\"$id\"]" "$f"
		local g; g=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:GeneratedUID.0" raw -o - - 2>/dev/null) && plutil -insert generateduid -json "[\"$g\"]" "$f"
		members=""
		local i=0 m
		while m=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:GroupMembership.$i" raw -o - - 2>/dev/null); do
			case "$sysusers" in *" $m "*) members="$members${members:+,}\"$m\"" ;; esac
			i=$((i + 1))
		done
		[ -n "$members" ] && plutil -insert users -json "[$members]" "$f"
	done < <(dscl . -list /Groups PrimaryGroupID)
	chmod -R go-rwx "$MNT/private/var/db/dslocal/nodes/Default"
	echo "make-disk: local directory: $(ls "$d/users" | wc -l | tr -d ' ') system users, $(ls "$d/groups" | wc -l | tr -d ' ') groups"
}
make_dslocal
# /etc/master.passwd is root-only on the host (cp skipped it): getpwuid(0)
# failed ("uid=0" without a name; CFPreferences then finds no home). The
# Copies by paths through a bundle's top-level symlinks (Frameworks,
# Resources, Support -> Versions/Current/...) made real directories, and the
# symlinks could not replace them later: CoreServices.framework/Frameworks
# lacked FSEvents.framework, so dlopen of .../Frameworks/FSEvents.framework/FSEvents
# failed and cfprefsd called a NULL FSEventStreamCreate. Merge them back.
if [ -n "$SSH_HOST" ]; then
	rsh_in "sh -s -- $(printf '%q' "$REMOTE_ROOT")" <<'REMOTE_MERGE'
set -eu
R=$1
for d in "$R"/System/Library/Frameworks/*.framework/* "$R"/System/Library/PrivateFrameworks/*.framework/* "$R"/System/Library/Frameworks/*.framework/Versions/A/Frameworks/*.framework/*; do
	[ -d "$d" ] && [ ! -L "$d" ] || continue
	n=${d##*/}; f=${d%/*}
	if [ "$n" != Versions ] && [ -d "$f/Versions/Current/$n" ]; then
		cp -R "$d/" "$f/Versions/Current/$n/" && rm -rf "$d" && ln -s "Versions/Current/$n" "$d"
	fi
done
REMOTE_MERGE
else
	for d in "$MNT"/System/Library/Frameworks/*.framework/* "$MNT"/System/Library/PrivateFrameworks/*.framework/* "$MNT"/System/Library/Frameworks/*.framework/Versions/A/Frameworks/*.framework/*; do
		n=${d##*/}; f=${d%/*}
		if [ -d "$d" ] && [ ! -L "$d" ] && [ "$n" != Versions ] && [ -d "$f/Versions/Current/$n" ]; then
			cp -R "$d/" "$f/Versions/Current/$n/" && rm -rf "$d" && ln -s "Versions/Current/$n" "$d"
		fi
	done
fi
# --- crash-loopers block: jobs whose program is not on this disk. launchd
# keeps their Mach ports and event subscriptions, so callers wait forever
# and event providers get ESRCH when they fire (UserEventAgent's alarm plug-in
# aborted, "error on event stream: 3 - No such process", 12 times a boot:
# maild/mobiletimerd/homeenergyd agents subscribe to com.apple.alarm). Moved
# aside, not deleted: <dir>-missing. (LaunchDaemons: the networking block below.)
if [ -n "$SSH_HOST" ]; then
	rsh_in "cat > $(printf '%q' "$REMOTE_WORK/la.sh")" <<'REMOTE_LA'
set -eu
R=$1
mkdir -p "$R/System/Library/LaunchAgents-missing"
while IFS=$(printf '\t') read -r base p; do
	f="$R/System/Library/LaunchAgents/$base"
	if [ -e "$f" ] && [ ! -e "$R$p" ] && [ ! -L "$R$p" ]; then
		mv "$f" "$R/System/Library/LaunchAgents-missing/"
	fi
done
echo "make-disk: $(ls "$R/System/Library/LaunchAgents-missing" | wc -l | tr -d ' ') LaunchAgents with missing programs set aside"
REMOTE_LA
	for f in /System/Library/LaunchAgents/*.plist; do
		[ -f "$f" ] || continue
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		[ -n "$p" ] && printf '%s\t%s\n' "${f##*/}" "$p"
	done | rsh_in "sh $(printf '%q' "$REMOTE_WORK/la.sh") $(printf '%q' "$REMOTE_ROOT")"
else
	for dir in LaunchAgents; do
		mkdir -p "$MNT/System/Library/$dir-missing"
		for f in "$MNT/System/Library/$dir"/*.plist; do
			p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
			if [ -n "$p" ] && [ ! -e "$MNT$p" ] && [ ! -L "$MNT$p" ]; then mv "$f" "$MNT/System/Library/$dir-missing/"; fi
		done
		echo "make-disk: $(ls "$MNT/System/Library/$dir-missing" | wc -l | tr -d ' ') $dir with missing programs set aside"
	done
fi
# syspolicyd's databases (ExecPolicy, SystemPolicy, KextPolicy...): it creates
# them, not the directory ("unable to open database file", then a CloudKit
# exception and SIGABRT); the readable configuration files come along.
mkdir -p "$MNT/private/var/db/SystemPolicyConfiguration"
cp /private/var/db/SystemPolicyConfiguration/*.plist "$MNT/private/var/db/SystemPolicyConfiguration/" 2>/dev/null || true
# The kernel's swap files: /System/Volumes/VM/swapfileN on macOS (the VM
# volume's mount point). Without the directory there is no swap ("Failed to
# open swap file 2" = ENOENT): once the compressor is full, memorystatus
# finds nothing to kill (vm-compressor-space-shortage) and the machine stalls.
mkdir -p "$MNT/System/Volumes/VM"
# --- end crash-loopers block
# world-readable /etc/passwd has the same accounts; no password is copied.
mkdir -p "$MNT/private/etc"
awk -F: '/^[^#]/ && NF >= 7 { printf "%s:*:%s:%s::0:0:%s:%s:%s\n", $1, $3, $4, $5, $6, $7 }' /etc/passwd > "$MNT/private/etc/master.passwd"
chmod 600 "$MNT/private/etc/master.passwd"
# System accounts' home folders (/etc/passwd), which a Mac creates at install
# and daemons need ("failed to resolve user's home directory": analyticsd exits
# at every launch, and others block on it): each one this Mac has and the disk
# lacks, empty, with this Mac's mode. Who owns it goes into the list the import
# applies after making the files root's (host/hfs-rootown.mjs; nothing here can
# chown). No contents are copied.
account_homes() {   # "uid gid mode /folder" of every account's home on this Mac
	awk -F: '/^[^#]/ && NF >= 7 && $6 ~ /^\// { print $6 }' /etc/passwd | sort -u | while read -r h; do
		case $h in /|/var/empty|/var/root|/dev/*|/Users/*) continue ;; esac
		case $h in /var/*) h=/private$h ;; esac
		[ -d "$h" ] && [ ! -L "$h" ] && stat -f "%u %g %Mp%Lp $h" "$h" 2>/dev/null || true
	done
}
set_ids() {
	find -x /bin /sbin /usr /System/Library /System/Applications \( -path /usr/local -o -path '*/PrivateHeaders' \) -prune -o -type f \( -perm -4000 -o -perm -2000 \) -exec stat -f "%u %g %Mp%Lp %N" {} + 2>/dev/null || true
}
if [ -n "$SSH_HOST" ]; then
	rsh_in "cat > $(printf '%q' "$REMOTE_WORK/owners.sh")" <<'REMOTE_OWNERS'
set -eu
R=$1
OWNERS="$R/System/Library/xnu-wasm/xnu-wasm-owners"
mkdir -p "${OWNERS%/*}"
echo "# uid gid mode|- R|- path: not plain root's (make-disk; host/hfs-rootown.mjs)" > "$OWNERS"
homes=0; setids=0
while read -r kind u g m p; do
	if [ "$kind" = H ]; then
		if [ ! -e "$R$p" ]; then mkdir -p "$R$p" && chmod "$m" "$R$p" && homes=$((homes + 1)); fi
		if [ -d "$R$p" ] && [ ! -L "$R$p" ]; then echo "$u $g $m - $p" >> "$OWNERS"; fi
	elif [ "$kind" = S ]; then
		if [ -f "$R$p" ] && [ ! -L "$R$p" ]; then echo "$u $g $m - $p" >> "$OWNERS"; setids=$((setids + 1)); fi
	fi
done
echo "make-disk: $homes system accounts' home folders"
echo "make-disk: $setids set-uid and set-gid programs"
REMOTE_OWNERS
	{ account_homes | sed 's/^/H /'; set_ids | sed 's/^/S /'; } | rsh_in "sh $(printf '%q' "$REMOTE_WORK/owners.sh") $(printf '%q' "$REMOTE_ROOT")"
else
	OWNERS="$MNT/System/Library/xnu-wasm/xnu-wasm-owners"
	mkdir -p "${OWNERS%/*}"
	echo "# uid gid mode|- R|- path: not plain root's (make-disk; host/hfs-rootown.mjs)" > "$OWNERS"
	homes=0
	while read -r u g m h; do
		if [ ! -e "$MNT$h" ]; then mkdir -p "$MNT$h" && chmod "$m" "$MNT$h" && homes=$((homes + 1)); fi
		if [ -d "$MNT$h" ] && [ ! -L "$MNT$h" ]; then echo "$u $g $m - $h" >> "$OWNERS"; fi
	done < <(account_homes)
	echo "make-disk: $homes system accounts' home folders"
	setids=0
	while read -r u g m f; do
		if [ -f "$MNT$f" ] && [ ! -L "$MNT$f" ]; then echo "$u $g $m - $f" >> "$OWNERS"; setids=$((setids + 1)); fi
	done < <(set_ids)
	echo "make-disk: $setids set-uid and set-gid programs"
fi
# Multi-user boot on this kernel (see web/multiuser-prep.sh, which does the
# same to older images from single-user): stand-ins for daemons that need
# hardware a browser tab does not have, a root shell on the console, and
# configd's InterfaceNamer not waiting minutes for a network driver family.
echo "make-disk: multi-user setup"
# applekeystored: launchd's boot task keystore-init runs the program itself
# ("--init"), and Apple's faults there (no Secure Enclave, no Preboot): the
# stand-in is for that. Its launchd job is off (vm_no_answer_labels below): a
# stand-in that exits never answers com.apple.applekeystored's messages, so
# securityd waited for ever in the login's keychain step.
# watchdogd (IOWatchdog): its stand-in holds com.apple.unblock and
# com.apple.watchdogd.optin.registration the same way; launched once per boot
# in the GUI boots' logs, so nothing messaged it there. Left as it is.
if [ -n "$SSH_HOST" ]; then
	rsh_in "sh -s -- $(printf '%q' "$REMOTE_ROOT")" <<'REMOTE_STANDINS'
set -eu
R=$1
for n in applekeystored watchdogd; do
	[ -e "$R/usr/libexec/$n" ] && mv "$R/usr/libexec/$n" "$R/usr/libexec/$n.apple"
	cp "$R/usr/bin/true" "$R/usr/libexec/$n"
done
REMOTE_STANDINS
else
	for n in applekeystored watchdogd; do   # Secure Enclave keybags; the hardware watchdog
		[ -e "$MNT/usr/libexec/$n" ] && mv "$MNT/usr/libexec/$n" "$MNT/usr/libexec/$n.apple"
		cp /usr/bin/true "$MNT/usr/libexec/$n"
	done
fi
mkdir -p "$MNT/System/Library/LaunchDaemons"
cat > "$MNT/System/Library/LaunchDaemons/org.xnu-wasm.console.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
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
PLIST
if [ -n "$SSH_HOST" ] && [ -f /System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist ]; then
	mkdir -p "$MNT/System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents"
	cp /System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist "$MNT/System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist"
fi
for k in WaitStackTimeout:1 WaitQuietTimeout:5; do
	plutil -replace "${k%%:*}" -float "${k##*:}" "$MNT/System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist" 2>/dev/null || true
done

if [ "$PROFILE" = dev ] && [ -d /Library/Developer/CommandLineTools ]; then
	echo "make-disk: Command Line Tools (clang, git, python3)"
	copy /Library/Developer/CommandLineTools
fi
if [ "$PROFILE" = full ]; then
	echo "make-disk: frameworks' resources (the code is in the shared cache)"
	copy /System/Library/Frameworks
	copy /System/Library/PrivateFrameworks
	copy /System/Library/Fonts
	# the desktop session's other pieces over 4 MiB (the small ones are copied
	# above): WindowServer's HID event system loads HIDPlugins (without them it
	# never checks in com.apple.iohideventsystem and waits on itself in
	# WSInitialize), CoreImage filters, audio, input methods, app extensions.
	# Not: AssetsV2 (~28 GB), LinguisticData, Templates, kernels.
	for p in HIDPlugins CoreImage Components Audio "Input Methods" ExtensionKit QuickLook PreferencePanes Wallpapers UserNotifications Video; do
		copy "/System/Library/$p"
	done
fi

# ---- Apple's apps (full profile): what the Dock and Launchpad point at ----
# /System/Applications (all, incl. Utilities; 0.7 GB on this APFS volume, which compresses, ~1.3 GB copied), Safari from the App
# cryptex (macOS 26: /Applications/Safari.app is a symlink to
# ../System/Cryptexes/App/System/Applications/Safari.app, the same path here),
# and /System/iOSSupport (~0.6 GB copied): the resources and plug-ins of the iOS
# frameworks the Catalyst apps (Podcasts, News, Books, Home, ...) link; their
# code is in the shared cache. Before the static trust cache, so their cdhashes
# are in it. Not copied: /Applications' other contents (user-installed apps).
copy_apps() {
	copy /System/Applications
	copy /System/Cryptexes/App/System/Applications
	copy /System/iOSSupport
	if [ -n "$SSH_HOST" ]; then
		rsh_in "sh -s -- $(printf '%q' "$REMOTE_ROOT")" <<'REMOTE_APPS'
set -eu
R=$1
mkdir -p "$R/Applications"
[ -e "$R/System/Cryptexes/App/System/Applications/Safari.app" ] && ln -sfn ../System/Cryptexes/App/System/Applications/Safari.app "$R/Applications/Safari.app"
REMOTE_APPS
	else
		mkdir -p "$MNT/Applications"
		[ -e "$MNT/System/Cryptexes/App/System/Applications/Safari.app" ] && ln -sfn ../System/Cryptexes/App/System/Applications/Safari.app "$MNT/Applications/Safari.app"
	fi
	return 0
}
if [ "$PROFILE" = full ]; then
	echo "make-disk: Apple's apps (/System/Applications, Safari, iOSSupport; ~1.9 GB)"
	copy_apps
fi

# ---- launchd jobs that cannot run here (networking agent) ----
# launchd keeps the Mach ports of a job whose daemon never checks in, so its
# callers wait forever: LaunchDaemons whose program is not on this image (7
# on cli) go to LaunchDaemons-missing, and without the GUI (profiles other
# than full) WindowServer too: its ports (com.apple.iohideventsystem, ...)
# held configd's network plug-ins: no DHCP in multi-user.
if [ -n "$SSH_HOST" ]; then
	rsh_in "cat > $(printf '%q' "$REMOTE_WORK/ld.sh")" <<'REMOTE_LD'
set -eu
R=$1; PROFILE=$2
mkdir -p "$R/System/Library/LaunchDaemons-missing"
moved=0
while IFS=$(printf '\t') read -r base p; do
	f="$R/System/Library/LaunchDaemons/$base"
	if [ -e "$f" ] && [ ! -e "$R$p" ] && [ ! -L "$R$p" ]; then
		mv "$f" "$R/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
	fi
done
if [ "$PROFILE" != full ] && [ -e "$R/System/Library/LaunchDaemons/com.apple.WindowServer.plist" ]; then
	mv "$R/System/Library/LaunchDaemons/com.apple.WindowServer.plist" "$R/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
fi
echo "make-disk: $moved launchd jobs set aside (LaunchDaemons-missing)"
REMOTE_LD
	for f in /System/Library/LaunchDaemons/*.plist; do
		[ -f "$f" ] || continue
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		[ -n "$p" ] && printf '%s\t%s\n' "${f##*/}" "$p"
	done | rsh_in "sh $(printf '%q' "$REMOTE_WORK/ld.sh") $(printf '%q' "$REMOTE_ROOT") $(printf '%q' "$PROFILE")"
else
	mkdir -p "$MNT/System/Library/LaunchDaemons-missing"
	moved=0
	for f in "$MNT"/System/Library/LaunchDaemons/*.plist; do
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		if [ -n "$p" ] && [ ! -e "$MNT$p" ] && [ ! -L "$MNT$p" ]; then
			mv "$f" "$MNT/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
		fi
	done
	if [ "$PROFILE" != full ] && [ -e "$MNT/System/Library/LaunchDaemons/com.apple.WindowServer.plist" ]; then
		mv "$MNT/System/Library/LaunchDaemons/com.apple.WindowServer.plist" "$MNT/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
	fi
	echo "make-disk: $moved launchd jobs set aside (LaunchDaemons-missing)"
fi
# ---- end launchd jobs ----

# ---- launchd overrides: a VirtualMac's hardware (XNU_VM_PROFILE) ----
# unset: cli and full turn off vm_failing_labels (below), every profile
# vm_no_answer_labels; 1: the long list too, any profile; 0: nothing.
# vm_no_answer_labels: applekeystored. Shown in one GUI boot: "launchctl bootout"
# of it let securityd go on ("applekeystored not available"). NOT tested: the
# job off through disabled.plist (that launchd then has no such service name,
# as after a bootout, is inferred).
# vm_failing_labels: two jobs that abort again and again here, 12-18 times
# each in five GUI boots' logs, for want of something this machine does not have:
# mobileactivationd validates an owner certificate from BootPolicy ("Failed to
# validate OIC"; not something to make up), cryptexd opens the Preboot volume
# and then lists the system cryptexes grafted on APFS. Tested: the disabled.plist
# mechanism, with the long list (mobileactivationd in it, cryptexd not), in two
# multi-user boots of 3 min at most. NOT tested: cryptexd off, these two alone,
# a GUI boot or a login with either off.
# The long list:
# Daemons for hardware and services a VM has none of (Wi-Fi, Bluetooth, NFC, a
# battery, thermal sensors, Touch ID, iCloud/Find My/push accounts, AirPlay,
# Spotlight indexing, Time Machine, software update, telemetry), turned off in
# launchd's own override database (what "launchctl disable" writes); the plists
# and binaries stay. Observed in single multi-user boots (busy host): airportd
# 46 s of guest CPU at guest uptime 19 min (fifth of all processes);
# thermalmonitord 20 s; cloudd and apsd crash-looped (16 crashes each in one
# 25 min boot, 4 and 14 in another). With the overrides the seven of
# these jobs that the controls' console logs name never show up there, and
# neither crash loop occurs (2 boots, 3 min at most).
# The long list is OFF by default: whether boots get faster is NOT established (one run
# reached the shell in 182 s against 86 s without it; agent-log) and nothing
# past the shell was tried with it. Uid 501 (the desktop user): the gui/501
# domain (that list is untested).
vm_disabled_labels() { cat <<'LABELS'
com.apple.airportd
com.apple.wifianalyticsd
com.apple.wifip2pd
com.apple.wifivelocityd
com.apple.wifiFirmwareLoader
com.apple.bluetoothd
com.apple.BluetoothUIService
com.apple.AirPlayXPCHelper
com.apple.nfcd
com.apple.rapportd
com.apple.thermalmonitord
com.apple.thermald
com.apple.PerfPowerServices
com.apple.PerfPowerServicesExtended
com.apple.perfpowermetricd
com.apple.powerdatad
com.apple.powerexperienced
com.apple.powerlogHelperd
com.apple.peakpowermanagerd
com.apple.usbpowerd
com.apple.biometrickitd
com.apple.prngseedd
com.apple.cloudd
com.apple.apsd
com.apple.icloud.findmydeviced
com.apple.icloud.searchpartyd
com.apple.findmymacd
com.apple.findmymacmessenger
com.apple.findmy.findmybeaconingd
com.apple.locationd
com.apple.analyticsd
com.apple.ecosystemanalyticsd
com.apple.audioanalyticsd
com.apple.osanalytics.osanalyticshelper
com.apple.symptomsd
com.apple.symptomsd-diag
com.apple.rtcreportingd
com.apple.spindump
com.apple.tailspind
com.apple.triald.system
com.apple.biomed
com.apple.coreduetd
com.apple.mobileassetd
com.apple.softwareupdated
com.apple.mobile.softwareupdated
com.apple.metadata.mds
com.apple.metadata.mds.index
com.apple.metadata.mds.index.readonly
com.apple.metadata.mds.scan
com.apple.metadata.mds.spindump
com.apple.backupd
com.apple.backupd-helper
org.cups.cupsd
org.cups.cups-lpd
LABELS
}
vm_failing_labels() { cat <<'LABELS'
com.apple.mobileactivationd
com.apple.security.cryptexd
LABELS
}
vm_user_disabled_labels() { cat <<'LABELS'
com.apple.photoanalysisd
com.apple.photolibraryd
com.apple.suggestd
com.apple.knowledge-agent
com.apple.cloudd
com.apple.bird
com.apple.triald
com.apple.tipsd
com.apple.gamed
com.apple.Siri.agent
com.apple.assistantd
com.apple.assistant_service
com.apple.corespeechd
com.apple.imagent
com.apple.homed
com.apple.remindd
com.apple.routined
com.apple.weatherd
com.apple.newsd
com.apple.sportsd
com.apple.passd
com.apple.parentalcontrols.check
com.apple.ScreenTimeAgent
com.apple.icloud.searchpartyuseragent
com.apple.findmymacmessenger
com.apple.AirPlayUIAgent
com.apple.BTServer.cloudpairing
com.apple.rapportd
com.apple.ContextStoreAgent
com.apple.amp.mediasharingd
com.apple.appleseed.seedusaged.postinstall
LABELS
}
# Jobs whose program here is a stand-in that cannot answer (make-disk's multi-user setup).
vm_no_answer_labels() { echo com.apple.applekeystored; }
disabled_plist() {
	echo '<?xml version="1.0" encoding="UTF-8"?>'
	echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
	echo '<plist version="1.0"><dict>'
	while read -r l; do [ -n "$l" ] && printf '\t<key>%s</key><true/>\n' "$l"; done
	echo '</dict></plist>'
}
case "${XNU_VM_PROFILE:-default}:$PROFILE" in
1:*) off="$(vm_no_answer_labels; vm_failing_labels; vm_disabled_labels)" ;;
default:cli|default:full) off="$(vm_no_answer_labels; vm_failing_labels)" ;;
default:*) off="$(vm_no_answer_labels)" ;;
*) off= ;;
esac
if [ -n "$off" ]; then
	mkdir -p "$MNT/private/var/db/com.apple.xpc.launchd"
	printf '%s\n' "$off" | disabled_plist > "$MNT/private/var/db/com.apple.xpc.launchd/disabled.plist"
	if [ "${XNU_VM_PROFILE:-}" = 1 ]; then
		vm_user_disabled_labels | disabled_plist > "$MNT/private/var/db/com.apple.xpc.launchd/disabled.501.plist"
	fi
	echo "make-disk: $(printf '%s\n' "$off" | wc -l | tr -d ' ') launchd jobs off for this machine (disabled.plist; XNU_VM_PROFILE=0: none)"
fi
# ---- end launchd overrides ----

# ---- Metal device, host GPU (gpu/metal2webgpu, docs/gpu-install.md section 1): full profile ----
# The XnuCpuMetal.bundle the site serves (gpu-bundle/XnuCpuMetal-bundle.tar.gz + .sha256,
# built by deploy/build-site.sh: xnulinux's plugin GPL-2.0-or-later, our libxnu_m2v.dylib MIT,
# own archive, own source archive at /source/xnu-cpu-metal-src.tar.gz). Only curl, shasum, tar
# and PlistBuddy here. XNU_GPU_BUNDLE=FILE: a local archive (FILE.sha256 beside it) instead of
# the site; XNU_GPU_BUNDLE_URL: another base URL; XNU_NO_GPU_BUNDLE=1: none (no desktop then).
# Before the static trust cache, so its code directories are in it.
GPU_ERR=
gpu_bundle_fetch() {  # gpu_bundle_fetch DIR: DIR/bundle.tar.gz, checked against its sha256
	local dir=$1 base want got
	if [ -n "${XNU_GPU_BUNDLE:-}" ]; then
		[ -f "$XNU_GPU_BUNDLE" ] || { GPU_ERR="XNU_GPU_BUNDLE=$XNU_GPU_BUNDLE is not a file"; return 1; }
		[ -f "$XNU_GPU_BUNDLE.sha256" ] || { GPU_ERR="no $XNU_GPU_BUNDLE.sha256 beside it"; return 1; }
		cp "$XNU_GPU_BUNDLE" "$dir/bundle.tar.gz" && cp "$XNU_GPU_BUNDLE.sha256" "$dir/bundle.sha256" || { GPU_ERR="cannot read $XNU_GPU_BUNDLE"; return 1; }
	else
		base=${XNU_GPU_BUNDLE_URL:-https://$ASSET_HOST/gpu-bundle}
		curl -fsSL -o "$dir/bundle.tar.gz" "$base/XnuCpuMetal-bundle.tar.gz" 2>/dev/null || { GPU_ERR="cannot download $base/XnuCpuMetal-bundle.tar.gz"; return 1; }
		curl -fsSL -o "$dir/bundle.sha256" "$base/XnuCpuMetal-bundle.tar.gz.sha256" 2>/dev/null || { GPU_ERR="cannot download $base/XnuCpuMetal-bundle.tar.gz.sha256"; return 1; }
	fi
	want=$(awk 'NR == 1 { print $1 }' "$dir/bundle.sha256")
	case "$want" in *[!0-9a-f]*|"") GPU_ERR="the .sha256 file does not hold a sha256"; return 1 ;; esac
	[ "${#want}" = 64 ] || { GPU_ERR="the .sha256 file does not hold a sha256"; return 1; }
	got=$(shasum -a 256 "$dir/bundle.tar.gz" | awk '{ print $1 }')
	[ "$got" = "$want" ] || { GPU_ERR="sha256 mismatch: the archive is $got, expected $want"; return 1; }
}
gpu_bundle_install() {  # gpu_bundle_install MNT DIR: unpack into MNT/Library/GPUBundles, WindowServer's variable
	local mnt=$1 dir=$2 ws
	# only XnuCpuMetal.bundle/..., nothing absolute or with ..
	tar -tzf "$dir/bundle.tar.gz" > "$dir/bundle.list" 2>/dev/null || { GPU_ERR="the archive does not unpack"; return 1; }
	if grep -q -E '^/|(^|/)\.\.(/|$)' "$dir/bundle.list" || grep -q -v '^XnuCpuMetal\.bundle/' "$dir/bundle.list"; then
		GPU_ERR="the archive holds files outside XnuCpuMetal.bundle/"; return 1
	fi
	if [ -n "$SSH_HOST" ]; then
		rsh_in "mkdir -p $(printf '%q' "$REMOTE_ROOT/Library/GPUBundles") && rm -rf $(printf '%q' "$REMOTE_ROOT/Library/GPUBundles/XnuCpuMetal.bundle") && tar -xzf - -C $(printf '%q' "$REMOTE_ROOT/Library/GPUBundles") && test -f $(printf '%q' "$REMOTE_ROOT/Library/GPUBundles/XnuCpuMetal.bundle/Contents/MacOS/XnuCpuMetal")" < "$dir/bundle.tar.gz" || { GPU_ERR="the archive did not unpack on $SSH_HOST"; return 1; }
		mkdir -p "$mnt/System/Library/LaunchDaemons"
		[ -f /System/Library/LaunchDaemons/com.apple.WindowServer.plist ] && cp /System/Library/LaunchDaemons/com.apple.WindowServer.plist "$mnt/System/Library/LaunchDaemons/com.apple.WindowServer.plist"
	else
		mkdir -p "$mnt/Library/GPUBundles" && rm -rf "$mnt/Library/GPUBundles/XnuCpuMetal.bundle" || { GPU_ERR="cannot write $mnt/Library/GPUBundles"; return 1; }
		# no owner to set: as for the rest of the disk, the site makes everything root's when it imports
		tar -xzf "$dir/bundle.tar.gz" -C "$mnt/Library/GPUBundles" || { GPU_ERR="the archive did not unpack"; return 1; }
		[ -f "$mnt/Library/GPUBundles/XnuCpuMetal.bundle/Contents/MacOS/XnuCpuMetal" ] || { GPU_ERR="no Contents/MacOS/XnuCpuMetal in the archive"; return 1; }
	fi
	# no generic shaders in WindowServer's job (gpu/metal2webgpu/tools/stage-host-backend.sh does the same)
	ws="$mnt/System/Library/LaunchDaemons/com.apple.WindowServer.plist"
	[ -f "$ws" ] || { GPU_ERR="no WindowServer job at $ws"; return 1; }
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables dict' "$ws" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Delete :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS' "$ws" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS string 1' "$ws" || { GPU_ERR="PlistBuddy could not edit $ws"; return 1; }
}
if [ "$PROFILE" = full ] && [ "${XNU_LAVAPIPE:-}" != 1 ]; then
	if [ "${XNU_NO_GPU_BUNDLE:-}" = 1 ]; then
		echo "make-disk: no Metal device bundle (XNU_NO_GPU_BUNDLE=1): the desktop cannot start on this disk"
	else
		echo "make-disk: Metal device bundle (host GPU, from ${XNU_GPU_BUNDLE:-${XNU_GPU_BUNDLE_URL:-https://$ASSET_HOST/gpu-bundle}})"
		mkdir "$WORK/gpu-bundle"
		if gpu_bundle_fetch "$WORK/gpu-bundle" && gpu_bundle_install "$MNT" "$WORK/gpu-bundle"; then
			echo "make-disk: Metal device bundle installed (sha256 verified)"
		else
			echo "make-disk: the Metal device bundle could not be installed: $GPU_ERR" >&2
			echo "make-disk: a full image without it cannot show a desktop. Try again, or XNU_NO_GPU_BUNDLE=1 to make the image anyway." >&2
			exit 1
		fi
	fi
fi
# ---- end Metal device, host GPU ----

# ---- Metal device, lavapipe (tools/xnu-gpu): parked, XNU_LAVAPIPE=1 only ----
# A built XnuCpuMetal.bundle (software Vulkan), if any.
# XNU_WASM_GPU_BUNDLE, else the repo's build output. The kernel's IOAccelerator
# names it; WindowServer needs a Metal device. Relabeled arm64e (kwemu runs PAC
# as NOPs) and ad-hoc signed here.
GPU_BUNDLE=${XNU_WASM_GPU_BUNDLE:-$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/work/xnulinux/gpu/xnu-cpu-metal/dist/XnuCpuMetal.bundle}
if [ "${XNU_LAVAPIPE:-}" = 1 ] && [ -d "$GPU_BUNDLE/Contents/MacOS" ]; then
	echo "make-disk: Metal device bundle (XnuCpuMetal, lavapipe)"
	mkdir -p "$MNT/Library/GPUBundles"
	rm -rf "$MNT/Library/GPUBundles/XnuCpuMetal.bundle"
	cp -R "$GPU_BUNDLE" "$MNT/Library/GPUBundles/"
	GB="$MNT/Library/GPUBundles/XnuCpuMetal.bundle"
	python3 - "$GB/Contents/MacOS/XnuCpuMetal" "$GB"/Contents/Frameworks/*.dylib <<'PY'
import struct, sys
for p in sys.argv[1:]:
    with open(p, 'r+b') as f:
        magic, cpu, sub = struct.unpack('<III', f.read(12))
        if magic == 0xfeedfacf and cpu == 0x0100000c:
            f.seek(8); f.write(struct.pack('<I', 0x80000002))
PY
	for f in "$GB"/Contents/Frameworks/*.dylib "$GB/Contents/MacOS/XnuCpuMetal" "$GB"; do codesign -s - --force "$f" 2>/dev/null || true; done
fi
# ---- end Metal device, lavapipe ----

# ---- opendirectoryd on HFS+ (tools/guest/od-nullsafe-lock.c): its SecureToken
# context needs an APFS volume, so it is NULL here, and PlistFile locked it
# after every successful password check: opendirectoryd crashed on each local
# login (dscl -authonly, loginwindow). The interposer makes NULL locks no-ops.
OD_SHIM_SRC=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/tools/guest/od-nullsafe-lock.c
OD_PLIST="$MNT/System/Library/LaunchDaemons/com.apple.opendirectoryd.plist"
if [ -n "$SSH_HOST" ] && [ -f /System/Library/LaunchDaemons/com.apple.opendirectoryd.plist ]; then
	mkdir -p "$MNT/System/Library/LaunchDaemons"
	cp /System/Library/LaunchDaemons/com.apple.opendirectoryd.plist "$OD_PLIST"
fi
if [ -f "$OD_PLIST" ]; then
	mkdir -p "$MNT/usr/local/lib"
	if [ -f "$OD_SHIM_SRC" ] && xcrun -f clang >/dev/null 2>&1; then
		xcrun clang -arch arm64e -dynamiclib -O2 -o "$MNT/usr/local/lib/od-nullsafe-lock.dylib" "$OD_SHIM_SRC" || true
	else
		curl -fsSL -o "$MNT/usr/local/lib/od-nullsafe-lock.dylib" "https://$ASSET_HOST/guest/od-nullsafe-lock.dylib" 2>/dev/null || true
	fi
	if [ -f "$MNT/usr/local/lib/od-nullsafe-lock.dylib" ]; then
		codesign -s - --force "$MNT/usr/local/lib/od-nullsafe-lock.dylib" 2>/dev/null || true
		echo "make-disk: opendirectoryd NULL-lock interposer"
		plutil -extract EnvironmentVariables raw "$OD_PLIST" >/dev/null 2>&1 || plutil -insert EnvironmentVariables -dictionary "$OD_PLIST"
		plutil -replace EnvironmentVariables.DYLD_INSERT_LIBRARIES -string /usr/local/lib/od-nullsafe-lock.dylib "$OD_PLIST"
	fi
fi
# ---- end opendirectoryd ----

# ---- desktop user (tools/xnu-gui/desktop-user.sh): full profile only ----
# a local admin "xnu" (password xnu) that loginwindow logs in by itself, no
# Setup Assistant; the image's own system accounts stay as make_dslocal made them
if [ "$PROFILE" = full ]; then
	if [ -n "$SSH_HOST" ]; then
		mkdir -p "$MNT/System/Library/CoreServices" "$MNT/Library/Preferences"
		[ -f /System/Library/CoreServices/SystemVersion.plist ] && cp /System/Library/CoreServices/SystemVersion.plist "$MNT/System/Library/CoreServices/SystemVersion.plist"
		[ -f /Library/Preferences/com.apple.loginwindow.plist ] && cp /Library/Preferences/com.apple.loginwindow.plist "$MNT/Library/Preferences/com.apple.loginwindow.plist"
	fi
	DU="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/tools/xnu-gui/desktop-user.sh"
	if [ -f "$DU" ]; then
		bash "$DU" "$MNT" xnu xnu
	elif curl -fsSL "https://$ASSET_HOST/tools/xnu-gui/desktop-user.sh" -o "$WORK/desktop-user.sh" 2>/dev/null; then
		bash "$WORK/desktop-user.sh" "$MNT" xnu xnu
	fi
fi
# ---- end desktop user ----

# ---- static trust cache (docs/code-signing.md): what Preboot holds on a Mac.
# The cdhash of every code directory of every signed Mach-O and dyld shared
# cache file on the disk, in Apple's trust cache format (version 2, sorted);
# the kernel loads it at boot and treats that code as platform code
# (CS_PLATFORM_BINARY), as AMFI does. Last, so it covers everything above.
# static_trust_cache ROOT OUT: scan the tree at ROOT, write the cache file OUT
# (also used by hand on a mounted image: sed -n '/^static_trust_cache()/,/^}/p')
static_trust_cache() {
perl -MDigest::SHA=sha1,sha256,sha384 -e '
	use strict; my ($root, $out) = @ARGV; my %tc; my $files = 0;
	my %H = (1 => \&sha1, 2 => \&sha256, 3 => \&sha256, 4 => \&sha384);
	sub rd { my ($fh, $off, $len) = @_; my $b = ""; seek($fh, $off, 0) or return ""; read($fh, $b, $len); $b }
	sub cds {   # (cdhash, hash type) of each code directory in the SuperBlob at $off
		my ($fh, $off, $size) = @_; my $b = rd($fh, $off, $size); return () if length($b) < 12;
		my ($m, undef, $n) = unpack("N3", $b); return () if $m != 0xfade0cc0; my @r;
		for my $i (0 .. ($n > 64 ? 64 : $n) - 1) {
			last if 20 + 8 * $i > length($b); my ($t, $o) = unpack("N2", substr($b, 12 + 8 * $i, 8));
			next unless $t == 0 || ($t >= 0x1000 && $t < 0x1005); next if $o + 40 > length($b);
			my ($cm, $cl) = unpack("N2", substr($b, $o, 8)); next if $cm != 0xfade0c02 || $o + $cl > length($b);
			my $ht = ord(substr($b, $o + 37, 1)); next unless $H{$ht};
			push @r, [substr($H{$ht}->(substr($b, $o, $cl)), 0, 20), $ht];
		}
		@r;
	}
	sub macho {
		my ($fh, $base) = @_; my $h = rd($fh, $base, 32); return () if length($h) < 32 || unpack("V", $h) != 0xfeedfacf;
		my ($ncmds, $sz) = unpack("V2", substr($h, 16, 8)); my $c = rd($fh, $base + 32, $sz > 1 << 20 ? 1 << 20 : $sz); my $p = 0;
		for (1 .. $ncmds) {
			last if $p + 8 > length($c); my ($cmd, $cs) = unpack("V2", substr($c, $p, 8));
			return cds($fh, $base + unpack("V", substr($c, $p + 8, 4)), unpack("V", substr($c, $p + 12, 4))) if $cmd == 0x1d && $p + 16 <= length($c);
			last if $cs < 8; $p += $cs;
		}
		();
	}
	sub entries {
		my ($path) = @_; open(my $fh, "<:raw", $path) or return (); my $h = rd($fh, 0, 64); return () if length($h) < 8;
		return macho($fh, 0) if unpack("V", $h) == 0xfeedfacf;
		my $be = unpack("N", $h);
		if ($be == 0xcafebabe || $be == 0xcafebabf) {   # fat
			my $n = unpack("N", substr($h, 4, 4)); return () if $n > 32; my @r;   # (Java class files share the magic)
			my $a = rd($fh, 8, $n * ($be == 0xcafebabe ? 20 : 32));
			for my $i (0 .. $n - 1) {
				my $off = $be == 0xcafebabe ? unpack("N", substr($a, 20 * $i + 8, 4)) : unpack("Q>", substr($a, 32 * $i + 8, 8));
				push @r, macho($fh, $off);
			}
			return @r;
		}
		if (substr($h, 0, 7) eq "dyld_v1") { my ($o, $s) = unpack("Q<2", substr($h, 0x28, 16)); return $s ? cds($fh, $o, $s) : () }
		();
	}
	use File::Find;
	find({ no_chdir => 1, wanted => sub { return if -l $_ || !-f _; my @e = entries($_); $files++ if @e; $tc{$_->[0]} //= $_->[1] for @e } }, $root);
	my @k = sort keys %tc;
	open(my $o, ">:raw", $out) or die "$out: $!";
	print $o pack("V a16 V", 2, join("", map { chr(int(rand(256))) } 1 .. 16), scalar @k);
	print $o pack("a20 C4", $_, $tc{$_}, 0, 0, 0) for @k;
	printf "make-disk: trust cache: %d cdhashes from %d signed files\n", scalar @k, $files;
' "$1" "$2"
}
sw_vers > "$MNT/.xnu-wasm-source"

if [ -n "$SSH_HOST" ]; then
	# Upload the small local overlay (dslocal, edited plists, desktop-user, .xnu-wasm-source).
	# Append desktop-user's owner entries rather than overwriting the remote owners file.
	if [ -f "$MNT/System/Library/xnu-wasm/xnu-wasm-owners" ]; then
		rsh_in "mkdir -p $(printf '%q' "$REMOTE_ROOT/System/Library/xnu-wasm") && cat >> $(printf '%q' "$REMOTE_ROOT/System/Library/xnu-wasm/xnu-wasm-owners")" < "$MNT/System/Library/xnu-wasm/xnu-wasm-owners"
		rm -f "$MNT/System/Library/xnu-wasm/xnu-wasm-owners"
	fi
	echo "make-disk: uploading metadata overlay to $SSH_HOST"
	( cd "$MNT" && COPYFILE_DISABLE=1 tar -c --no-mac-metadata -f - . ) | ssh_extract "$REMOTE_ROOT"

	echo "make-disk: static trust cache (on $SSH_HOST)"
	rsh_in "mkdir -p $(printf '%q' "$REMOTE_ROOT/System/Library/xnu-wasm") && perl -MDigest::SHA=sha1,sha256,sha384 - $(printf '%q' "$REMOTE_ROOT") $(printf '%q' "$REMOTE_ROOT/System/Library/xnu-wasm/StaticTrustCache")" <<'TRUST_CACHE_PL'
	use strict; my ($root, $out) = @ARGV; my %tc; my $files = 0;
	my %H = (1 => \&sha1, 2 => \&sha256, 3 => \&sha256, 4 => \&sha384);
	sub rd { my ($fh, $off, $len) = @_; my $b = ""; seek($fh, $off, 0) or return ""; read($fh, $b, $len); $b }
	sub cds {
		my ($fh, $off, $size) = @_; my $b = rd($fh, $off, $size); return () if length($b) < 12;
		my ($m, undef, $n) = unpack("N3", $b); return () if $m != 0xfade0cc0; my @r;
		for my $i (0 .. ($n > 64 ? 64 : $n) - 1) {
			last if 20 + 8 * $i > length($b); my ($t, $o) = unpack("N2", substr($b, 12 + 8 * $i, 8));
			next unless $t == 0 || ($t >= 0x1000 && $t < 0x1005); next if $o + 40 > length($b);
			my ($cm, $cl) = unpack("N2", substr($b, $o, 8)); next if $cm != 0xfade0c02 || $o + $cl > length($b);
			my $ht = ord(substr($b, $o + 37, 1)); next unless $H{$ht};
			push @r, [substr($H{$ht}->(substr($b, $o, $cl)), 0, 20), $ht];
		}
		@r;
	}
	sub macho {
		my ($fh, $base) = @_; my $h = rd($fh, $base, 32); return () if length($h) < 32 || unpack("V", $h) != 0xfeedfacf;
		my ($ncmds, $sz) = unpack("V2", substr($h, 16, 8)); my $c = rd($fh, $base + 32, $sz > 1 << 20 ? 1 << 20 : $sz); my $p = 0;
		for (1 .. $ncmds) {
			last if $p + 8 > length($c); my ($cmd, $cs) = unpack("V2", substr($c, $p, 8));
			return cds($fh, $base + unpack("V", substr($c, $p + 8, 4)), unpack("V", substr($c, $p + 12, 4))) if $cmd == 0x1d && $p + 16 <= length($c);
			last if $cs < 8; $p += $cs;
		}
		();
	}
	sub entries {
		my ($path) = @_; open(my $fh, "<:raw", $path) or return (); my $h = rd($fh, 0, 64); return () if length($h) < 8;
		return macho($fh, 0) if unpack("V", $h) == 0xfeedfacf;
		my $be = unpack("N", $h);
		if ($be == 0xcafebabe || $be == 0xcafebabf) {
			my $n = unpack("N", substr($h, 4, 4)); return () if $n > 32; my @r;
			my $a = rd($fh, 8, $n * ($be == 0xcafebabe ? 20 : 32));
			for my $i (0 .. $n - 1) {
				my $off = $be == 0xcafebabe ? unpack("N", substr($a, 20 * $i + 8, 4)) : unpack("Q>", substr($a, 32 * $i + 8, 8));
				push @r, macho($fh, $off);
			}
			return @r;
		}
		if (substr($h, 0, 7) eq "dyld_v1") { my ($o, $s) = unpack("Q<2", substr($h, 0x28, 16)); return $s ? cds($fh, $o, $s) : () }
		();
	}
	use File::Find;
	find({ no_chdir => 1, wanted => sub { return if -l $_ || !-f _; my @e = entries($_); $files++ if @e; $tc{$_->[0]} //= $_->[1] for @e } }, $root);
	my @k = sort keys %tc;
	open(my $o, ">:raw", $out) or die "$out: $!";
	print $o pack("V a16 V", 2, join("", map { chr(int(rand(256))) } 1 .. 16), scalar @k);
	print $o pack("a20 C4", $_, $tc{$_}, 0, 0, 0) for @k;
	printf "make-disk: trust cache: %d cdhashes from %d signed files\n", scalar @k, $files;
TRUST_CACHE_PL

	rsh "du -sh $(printf '%q' "$REMOTE_ROOT")" | sed 's/^/make-disk: contents /'
	[ -s "$WORK/copy-errors.txt" ] && echo "make-disk: $(wc -l < "$WORK/copy-errors.txt" | tr -d ' ') files not readable as you (skipped; see below)" && head -5 "$WORK/copy-errors.txt"

	echo "make-disk: building HFSX image and compressing on $SSH_HOST"
	if [ "$REMOTE_OS" = Darwin ]; then
		rsh "hdiutil detach -quiet $(printf '%q' "$REMOTE_MNT") && rm -f $(printf '%q' "$REMOTE_OUT") && hdiutil convert -quiet $(printf '%q' "$REMOTE_IMG") -format UDZO -imagekey zlib-level=1 -o $(printf '%q' "$REMOTE_OUT")"
		REMOTE_MNT=
	else
		rsh_in "mkdir -p $(printf '%q' "$(dirname "$REMOTE_OUT")") && rm -f $(printf '%q' "$REMOTE_OUT") && python3 - $(printf '%q' "$REMOTE_ROOT") $(printf '%q' "$REMOTE_OUT") --size $(printf '%q' "$VOL_SIZE") --volname xnuroot" <<'MKHFSX_PY'
import argparse, base64, os, stat, struct, sys, time, unicodedata, zlib

BLOCK_SIZE = 4096
SECTOR_SIZE = 512
CAT_NODE_SIZE = 8192
EXT_NODE_SIZE = 4096
MAC_EPOCH_OFFSET = 2082844800

def parse_size(s):
    s = s.strip().lower()
    mult = 1
    if s.endswith('g') or s.endswith('gb'): mult, s = 1024 ** 3, s.rstrip('gb')
    elif s.endswith('m') or s.endswith('mb'): mult, s = 1024 ** 2, s.rstrip('mb')
    elif s.endswith('k') or s.endswith('kb'): mult, s = 1024, s.rstrip('kb')
    return ((int(float(s) * mult) + BLOCK_SIZE - 1) // BLOCK_SIZE) * BLOCK_SIZE

def mac_time(ts):
    return max(0, min(0xFFFFFFFF, int(ts) + MAC_EPOCH_OFFSET))

def encode_hfs_name(name):
    name = name.replace(':', '/')
    if not name.isascii(): name = unicodedata.normalize('NFD', name)
    raw = name.encode('utf-16-be')
    return raw, struct.unpack(f'>{len(raw) // 2}H', raw)

def make_cat_key(parent_id, name_raw, unit_count):
    return struct.pack('>HIH', 6 + len(name_raw), parent_id, unit_count) + name_raw

def make_fork_data(logical_size, clump_size, start_block, block_count):
    if block_count == 0: return struct.pack('>QII', 0, clump_size, 0) + b'\x00' * 64
    return struct.pack('>QIIII', logical_size, clump_size, block_count, start_block, block_count) + b'\x00' * 56

def load_owners(root_dir):
    path = os.path.join(root_dir, 'System', 'Library', 'xnu-wasm', 'xnu-wasm-owners')
    exact, recursive = {}, []
    if not os.path.isfile(path): return exact, recursive
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#'): continue
            parts = line.split(None, 4)
            if len(parts) != 5: continue
            uid, gid = int(parts[0]), int(parts[1])
            mode = None if parts[2] == '-' else int(parts[2], 8)
            norm = '/' + parts[4].strip('/')
            if parts[3] == 'R': recursive.append((norm, uid, gid, mode))
            else: exact[norm] = (uid, gid, mode)
    recursive.sort(key=lambda x: len(x[0]))
    return exact, recursive

def resolve_owner(rel_path, default_mode, exact, recursive):
    uid, gid, mode = 0, 0, default_mode
    for prefix, r_uid, r_gid, r_mode in recursive:
        if rel_path == prefix or rel_path.startswith(prefix + '/'):
            uid, gid = r_uid, r_gid
            if r_mode is not None: mode = (mode & 0o170000) | (r_mode & 0o7777)
    if rel_path in exact:
        uid, gid, e_mode = exact[rel_path]
        if e_mode is not None: mode = (mode & 0o170000) | (e_mode & 0o7777)
    return uid, gid, mode

def serialize_btree_node(records, node_size, f_link, b_link, kind, height):
    buf = bytearray(node_size)
    struct.pack_into('>IIbbHH', buf, 0, f_link, b_link, kind, height, len(records), 0)
    pos, offsets = 14, []
    for rec in records:
        offsets.append(pos)
        buf[pos:pos + len(rec)] = rec
        pos += len(rec)
    offsets.append(pos)
    off_pos = node_size - 2
    for o in offsets:
        struct.pack_into('>H', buf, off_pos, o)
        off_pos -= 2
    return bytes(buf)

def build_catalog_btree(entries):
    entries.sort(key=lambda x: x[0])
    leaf_records = [(k, k + r) for _, k, r in entries]
    leaf_groups, cur, cur_fk, used = [], [], None, 16
    for kb, fr in leaf_records:
        need = len(fr) + 2
        if cur and used + need > CAT_NODE_SIZE:
            leaf_groups.append((cur_fk, cur))
            cur, cur_fk, used = [], None, 16
        if cur_fk is None: cur_fk = kb
        cur.append(fr)
        used += need
    if cur: leaf_groups.append((cur_fk, cur))

    header_map_bits = (CAT_NODE_SIZE - 248 - 8) * 8
    map_node_bits = (CAT_NODE_SIZE - 14 - 4) * 8

    def build_levels(base_id):
        levels = [(-1, 1, base_id, leaf_groups)]
        prev_start, prev_groups, height = base_id, leaf_groups, 2
        while len(prev_groups) > 1:
            idx_groups, cur_i, cur_fk_i, u = [], [], None, 16
            for i, (fk, _) in enumerate(prev_groups):
                irec = fk + struct.pack('>I', prev_start + i)
                need = len(irec) + 2
                if cur_i and u + need > CAT_NODE_SIZE:
                    idx_groups.append((cur_fk_i, cur_i))
                    cur_i, cur_fk_i, u = [], None, 16
                if cur_fk_i is None: cur_fk_i = fk
                cur_i.append(irec)
                u += need
            if cur_i: idx_groups.append((cur_fk_i, cur_i))
            next_start = prev_start + len(prev_groups)
            levels.append((0, height, next_start, idx_groups))
            prev_start, prev_groups, height = next_start, idx_groups, height + 1
        return levels, prev_start + len(prev_groups)

    num_map_nodes = 0
    while True:
        levels, total_nodes = build_levels(1 + num_map_nodes)
        need_maps = 0 if total_nodes <= header_map_bits else (total_nodes - header_map_bits + map_node_bits - 1) // map_node_bits
        if need_maps == num_map_nodes: break
        num_map_nodes = need_maps

    hdr = bytearray(CAT_NODE_SIZE)
    struct.pack_into('>IIbbHH', hdr, 0, 1 if num_map_nodes else 0, 0, 1, 0, 3, 0)
    struct.pack_into('>HIIIIHHIIHIBBI', hdr, 14, len(levels), levels[-1][2], len(leaf_records),
                     levels[0][2], levels[0][2] + len(levels[0][3]) - 1, CAT_NODE_SIZE, 516,
                     total_nodes, 0, 0, 65536, 0, 0xBC, 6)
    map_bytes_hdr = CAT_NODE_SIZE - 248 - 8
    bits_in_hdr = min(total_nodes, map_bytes_hdr * 8)
    hdr[248:248 + bits_in_hdr // 8] = b'\xff' * (bits_in_hdr // 8)
    if bits_in_hdr % 8: hdr[248 + bits_in_hdr // 8] = (0xFF << (8 - bits_in_hdr % 8)) & 0xFF
    struct.pack_into('>HHHH', hdr, CAT_NODE_SIZE - 8, CAT_NODE_SIZE - 8, 248, 120, 14)
    out_nodes = [bytes(hdr)]

    bit_offset, map_bytes_node = map_bytes_hdr * 8, CAT_NODE_SIZE - 18
    for m in range(num_map_nodes):
        mn = bytearray(CAT_NODE_SIZE)
        struct.pack_into('>IIbbHH', mn, 0, (m + 2) if (m + 1 < num_map_nodes) else 0, 0, 2, 0, 1, 0)
        bits_here = min(total_nodes - bit_offset, map_bytes_node * 8)
        mn[14:14 + bits_here // 8] = b'\xff' * (bits_here // 8)
        if bits_here % 8: mn[14 + bits_here // 8] = (0xFF << (8 - bits_here % 8)) & 0xFF
        struct.pack_into('>HH', mn, CAT_NODE_SIZE - 4, 14 + map_bytes_node, 14)
        out_nodes.append(bytes(mn))
        bit_offset += map_bytes_node * 8

    for kind, height, start_id, groups in levels:
        n = len(groups)
        for i, (_, recs) in enumerate(groups):
            out_nodes.append(serialize_btree_node(recs, CAT_NODE_SIZE,
                (start_id + i + 1) if (i + 1 < n) else 0,
                (start_id + i - 1) if (i > 0) else 0, kind, height))
    return out_nodes

def build_extents_btree():
    buf = bytearray(EXT_NODE_SIZE)
    struct.pack_into('>IIbbHH', buf, 0, 0, 0, 1, 0, 3, 0)
    struct.pack_into('>HIIIIHHIIHIBBI', buf, 14, 0, 0, 0, 0, 0, EXT_NODE_SIZE, 10, 1, 0, 0, 4096, 0, 0, 2)
    buf[248] = 0x80
    struct.pack_into('>HHHH', buf, EXT_NODE_SIZE - 8, EXT_NODE_SIZE - 8, 248, 120, 14)
    return bytes(buf)

def build_hfsx(src_dir, img_path, volname, size_bytes):
    t0 = time.monotonic()
    src_dir = os.path.abspath(src_dir)
    now_mac = mac_time(time.time())
    exact_owners, rec_owners = load_owners(src_dir)
    next_cnid, dir_cnid, items, valence = 16, {'': 2}, [], {2: 0}
    file_count = folder_count = 0

    for root, dirs, files in os.walk(src_dir, topdown=True, followlinks=False):
        rel_root = os.path.relpath(root, src_dir)
        if rel_root == '.': rel_root = ''
        parent_id = dir_cnid[rel_root]
        dirs.sort(); files.sort()
        real_dirs = []
        for d in dirs:
            ap = os.path.join(root, d); st = os.lstat(ap)
            rp = (rel_root + '/' + d) if rel_root else d
            cnid = next_cnid; next_cnid += 1
            if stat.S_ISLNK(st.st_mode):
                items.append(('link', cnid, parent_id, d, ap, '/' + rp, st, os.readlink(ap).encode('utf-8', 'surrogateescape')))
                valence[parent_id] += 1; file_count += 1
            else:
                dir_cnid[rp] = cnid; valence[cnid] = 0; valence[parent_id] += 1; folder_count += 1
                items.append(('dir', cnid, parent_id, d, ap, '/' + rp, st, None))
                real_dirs.append(d)
        dirs[:] = real_dirs
        for f in files:
            ap = os.path.join(root, f); st = os.lstat(ap)
            rp = (rel_root + '/' + f) if rel_root else f
            if stat.S_ISLNK(st.st_mode):
                cnid = next_cnid; next_cnid += 1
                items.append(('link', cnid, parent_id, f, ap, '/' + rp, st, os.readlink(ap).encode('utf-8', 'surrogateescape')))
                valence[parent_id] += 1; file_count += 1
            elif stat.S_ISREG(st.st_mode):
                cnid = next_cnid; next_cnid += 1
                items.append(('file', cnid, parent_id, f, ap, '/' + rp, st, None))
                valence[parent_id] += 1; file_count += 1

    total_data_blocks = sum(((len(t) if k == 'link' else st.st_size) + BLOCK_SIZE - 1) // BLOCK_SIZE
                            for k, _, _, _, _, _, st, t in items if k != 'dir')

    def build_entries(data_start):
        entries = []
        vn_raw, vn_units = encode_hfs_name(volname)
        entries.append(((1, vn_units), make_cat_key(1, vn_raw, len(vn_units)),
            struct.pack('>HHIIIIIIIII B B H I 16s 16s II', 1, 0, valence[2], 2,
                now_mac, now_mac, now_mac, now_mac, 0, 0, 0, 0, 0, 0o040755, 0, b'\x00' * 16, b'\x00' * 16, 0, 0)))
        entries.append(((2, ()), make_cat_key(2, b'', 0), struct.pack('>hhIH', 3, 0, 1, len(vn_units)) + vn_raw))
        cur_blk, file_layout = data_start, []
        for kind, cnid, parent_id, name, ap, rp, st, target in items:
            n_raw, n_units = encode_hfs_name(name)
            key = make_cat_key(parent_id, n_raw, len(n_units))
            mt, ct, at = mac_time(st.st_mtime), mac_time(st.st_ctime), mac_time(st.st_atime)
            if kind == 'dir':
                uid, gid, mode = resolve_owner(rp, 0o040000 | (st.st_mode & 0o7777), exact_owners, rec_owners)
                rec = struct.pack('>HHIIIIIIIII B B H I 16s 16s II', 1, 0, valence[cnid], cnid,
                    ct, mt, ct, at, 0, uid, gid, 0, 0, mode, 0, b'\x00' * 16, b'\x00' * 16, 0, 0)
                entries.append(((parent_id, n_units), key, rec))
                entries.append(((cnid, ()), make_cat_key(cnid, b'', 0), struct.pack('>hhIH', 3, 0, parent_id, len(n_units)) + n_raw))
            else:
                if kind == 'link':
                    sz = len(target); uid, gid, mode = resolve_owner(rp, 0o120777, exact_owners, rec_owners)
                    ui = b'slnk' + b'rhap' + b'\x00' * 8
                else:
                    sz = st.st_size; uid, gid, mode = resolve_owner(rp, 0o100000 | (st.st_mode & 0o7777), exact_owners, rec_owners)
                    ui = b'\x00' * 16
                n_blks = (sz + BLOCK_SIZE - 1) // BLOCK_SIZE
                start_blk = cur_blk if n_blks > 0 else 0
                if n_blks > 0:
                    file_layout.append((kind, target if kind == 'link' else ap, sz, start_blk, n_blks))
                    cur_blk += n_blks
                rec = struct.pack('>HHIIIIIIIII B B H I 16s 16s II', 2, 0, 0, cnid,
                    ct, mt, ct, at, 0, uid, gid, 0, 0, mode, 0, ui, b'\x00' * 16, 0, 0) + make_fork_data(sz, 0, start_blk, n_blks) + make_fork_data(0, 0, 0, 0)
                entries.append(((parent_id, n_units), key, rec))
                entries.append(((cnid, ()), make_cat_key(cnid, b'', 0), struct.pack('>hhIH', 4, 0, parent_id, len(n_units)) + n_raw))
        return entries, file_layout, cur_blk

    probe_entries, _, _ = build_entries(0)
    cat_nodes = len(build_catalog_btree(probe_entries))
    cat_blocks = cat_nodes * (CAT_NODE_SIZE // BLOCK_SIZE)
    total_blocks = max(size_bytes // BLOCK_SIZE, 2 + cat_blocks + total_data_blocks + 256)
    while True:
        alloc_blocks = ((total_blocks + 7) // 8 + BLOCK_SIZE - 1) // BLOCK_SIZE
        ext_start = 1 + alloc_blocks
        cat_start = ext_start + 1
        data_start = cat_start + cat_blocks
        data_end = data_start + total_data_blocks
        if data_end < total_blocks: break
        total_blocks = data_end + 1024
    vol_size = total_blocks * BLOCK_SIZE
    final_entries, file_layout, data_end = build_entries(data_start)
    cat_nodes_bytes = build_catalog_btree(final_entries)

    vh = struct.pack('>HH17IQ32s', 0x4858, 5, 0x100, 0x31302E30, 0, now_mac, now_mac, 0, now_mac,
                     file_count, folder_count, BLOCK_SIZE, total_blocks, total_blocks - data_end - 1,
                     data_end, 65536, 65536, next_cnid, 1, 1, b'\x00' * 32)
    vh += make_fork_data(alloc_blocks * BLOCK_SIZE, alloc_blocks * BLOCK_SIZE, 1, alloc_blocks)
    vh += make_fork_data(EXT_NODE_SIZE, EXT_NODE_SIZE, ext_start, 1)
    vh += make_fork_data(cat_nodes * CAT_NODE_SIZE, 65536, cat_start, cat_blocks)
    vh += make_fork_data(0, 0, 0, 0) + make_fork_data(0, 0, 0, 0)

    bitmap = bytearray(alloc_blocks * BLOCK_SIZE)
    bitmap[0:data_end // 8] = b'\xff' * (data_end // 8)
    if data_end % 8: bitmap[data_end // 8] = (0xFF << (8 - data_end % 8)) & 0xFF
    last_blk = total_blocks - 1
    bitmap[last_blk // 8] |= 1 << (7 - (last_blk % 8))

    with open(img_path, 'wb') as out:
        out.truncate(vol_size)
        out.seek(1024); out.write(vh)
        out.seek(BLOCK_SIZE); out.write(bitmap)
        out.seek(ext_start * BLOCK_SIZE); out.write(build_extents_btree())
        out.seek(cat_start * BLOCK_SIZE)
        for node in cat_nodes_bytes: out.write(node)
        for kind, src, sz, start_blk, _ in file_layout:
            out.seek(start_blk * BLOCK_SIZE)
            if kind == 'link': out.write(src)
            else:
                with open(src, 'rb') as inf:
                    rem = sz
                    while rem > 0:
                        chunk = inf.read(min(4 * 1024 * 1024, rem))
                        if not chunk: break
                        out.write(chunk); rem -= len(chunk)
        out.seek(vol_size - 1024); out.write(vh)
    print(f'make-disk: HFSX volume: {file_count} files, {folder_count} dirs, {data_end * BLOCK_SIZE / (1024 ** 3):.2f} GiB / {vol_size / (1024 ** 3):.1f} GiB in {time.monotonic() - t0:.1f}s', file=sys.stderr)

def raw_to_udzo(img_path, dmg_path, zlib_level=1):
    t0 = time.monotonic()
    total_sectors = os.path.getsize(img_path) // SECTOR_SIZE
    chunk_sectors = 512
    zero_chunk = b'\x00' * (chunk_sectors * SECTOR_SIZE)
    runs, data_pos = [], 0
    with open(img_path, 'rb') as inf, open(dmg_path, 'wb') as out:
        sector = 0
        while sector < total_sectors:
            cnt = min(chunk_sectors, total_sectors - sector)
            buf = inf.read(cnt * SECTOR_SIZE)
            if (cnt == chunk_sectors and buf == zero_chunk) or (cnt < chunk_sectors and not any(buf)):
                if runs and runs[-1][0] == 0:
                    t, s0, c0, o0, l0 = runs[-1]; runs[-1] = (t, s0, c0 + cnt, o0, l0)
                else: runs.append((0, sector, cnt, 0, 0))
            else:
                packed = zlib.compress(buf, zlib_level)
                out.write(packed); runs.append((0x80000005, sector, cnt, data_pos, len(packed)))
                data_pos += len(packed)
            sector += cnt
        mish = bytearray(204 + (len(runs) + 1) * 40)
        struct.pack_into('>4sIQQQII', mish, 0, b'mish', 1, 0, total_sectors, 0, chunk_sectors, 0)
        struct.pack_into('>I', mish, 200, len(runs) + 1)
        off = 204
        for r in runs: struct.pack_into('>IIQQQQ', mish, off, r[0], 0, r[1], r[2], r[3], r[4]); off += 40
        struct.pack_into('>IIQQQQ', mish, off, 0xFFFFFFFF, 0, total_sectors, 0, data_pos, 0)
        b64 = base64.b64encode(mish).decode('ascii')
        xml = ('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
               '<plist version="1.0">\n<dict>\n<key>resource-fork</key>\n<dict>\n<key>blkx</key>\n<array>\n<dict>\n'
               '<key>Attributes</key><string>0x0050</string>\n<key>CFName</key><string>xnuroot (Apple_HFSX : 0)</string>\n'
               '<key>Data</key>\n<data>\n' + '\n'.join(b64[i:i+76] for i in range(0, len(b64), 76)) + '\n</data>\n'
               '<key>ID</key><string>0</string>\n<key>Name</key><string>xnuroot (Apple_HFSX : 0)</string>\n'
               '</dict>\n</array>\n</dict>\n</dict>\n</plist>\n').encode('utf-8')
        out.write(xml)
        koly = bytearray(512)
        struct.pack_into('>4sIIIQQQ', koly, 0, b'koly', 4, 512, 1, 0, 0, data_pos)
        struct.pack_into('>QQ', koly, 0xD8, data_pos, len(xml))
        struct.pack_into('>Q', koly, 0x1EC, total_sectors)
        out.write(koly)
    print(f'make-disk: UDZO compressed to {os.path.getsize(dmg_path) / (1024 ** 2):.1f} MiB in {time.monotonic() - t0:.1f}s', file=sys.stderr)

ap = argparse.ArgumentParser()
ap.add_argument('src'); ap.add_argument('out')
ap.add_argument('--size', default='16g'); ap.add_argument('--volname', default='xnuroot')
args = ap.parse_args()
raw = args.out + '.raw.tmp'
try:
    build_hfsx(args.src, raw, args.volname, parse_size(args.size))
    raw_to_udzo(raw, args.out, 1)
finally:
    if os.path.exists(raw): os.remove(raw)
MKHFSX_PY
	fi
	remote_sz=$(rsh "du -h $(printf '%q' "$REMOTE_OUT") | cut -f1")
	echo "make-disk: wrote $SSH_HOST:$REMOTE_OUT ($remote_sz)"
	echo "Open https://$ASSET_HOST (or the local page) and drop that file in."
	exit 0
fi

echo "make-disk: static trust cache"
mkdir -p "$MNT/System/Library/xnu-wasm"
static_trust_cache "$MNT" "$MNT/System/Library/xnu-wasm/StaticTrustCache"
# ---- end static trust cache ----

du -sh "$MNT" | sed 's/^/make-disk: contents /'
[ -s "$WORK/copy-errors.txt" ] && echo "make-disk: $(wc -l < "$WORK/copy-errors.txt" | tr -d ' ') files not readable as you (skipped; see below)" && head -5 "$WORK/copy-errors.txt"

hdiutil detach -quiet "$MNT"; MNT=
echo "make-disk: compressing"
rm -f "$OUT"
hdiutil convert -quiet "$IMG" -format UDZO -imagekey zlib-level=1 -o "$OUT"
echo "make-disk: wrote $OUT ($(du -h "$OUT" | cut -f1))"
echo "Open https://$ASSET_HOST (or the local page) and drop that file in."
[ -n "${OUT_OPT:-}" ] || open -R "$OUT" 2>/dev/null || true
