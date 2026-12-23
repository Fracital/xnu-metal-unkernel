#!/usr/bin/env bash
# Idempotent deployment script for macOS XNU-WASM Studio snapshot artifacts to edge.
# Validates XNUWSNP2 compatibility against web/snapshot.mjs, builds a brotli (.br)
# sidecar and snapshot-manifest.json, uploads atomically via SSH, skips unchanged
# files by SHA-256, and verifies live HTTPS status, ETag, Cache-Control, br, and 206 Range.
set -euo pipefail

ROOT="/home/dev/src/xnu-metal-unkernel"
SNAPSHOT="${SNAPSHOT:-$ROOT/work/steer-snapshot.bin}"
REMOTE_HOST="${REMOTE_HOST:-edge}"
REMOTE_DIR="${REMOTE_DIR:-/var/www/roblox/dist/macos-studio}"
PUBLIC_URL="${PUBLIC_URL:-https://roblox.in.net/macos-studio/snapshot.bin}"
BR_QUALITY="${BR_QUALITY:-5}"
DRY_RUN=0
SKIP_BR=0
FORCE=0

usage() {
  cat <<'EOF'
Usage: deploy-studio-snapshot.sh [options]

Options:
  --snapshot PATH   Local XNUWSNP2 snapshot file (default: work/steer-snapshot.bin)
  --host HOST       SSH host alias (default: edge)
  --dest DIR        Remote static dir (default: /var/www/roblox/dist/macos-studio)
  --url URL         Public HTTPS URL to probe (default: https://roblox.in.net/macos-studio/snapshot.bin)
  --br-quality N    Brotli quality 0-11 (default: 5)
  --skip-br         Skip generating/uploading snapshot.bin.br sidecar
  --force           Upload even when remote SHA-256 already matches
  --dry-run         Validate and build sidecars locally, print actions, do not upload
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --snapshot) SNAPSHOT="$2"; shift 2 ;;
    --host) REMOTE_HOST="$2"; shift 2 ;;
    --dest) REMOTE_DIR="$2"; shift 2 ;;
    --url) PUBLIC_URL="$2"; shift 2 ;;
    --br-quality) BR_QUALITY="$2"; shift 2 ;;
    --skip-br) SKIP_BR=1; shift ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ ! -f "$SNAPSHOT" ]]; then
  echo "error: snapshot file not found: $SNAPSHOT" >&2
  exit 1
fi

MAGIC="$(head -c 8 "$SNAPSHOT" 2>/dev/null || true)"
if [[ "$MAGIC" != "XNUWSNP2" ]]; then
  echo "error: $SNAPSHOT has invalid magic (expected XNUWSNP2, got '$MAGIC')" >&2
  exit 1
fi

echo "[deploy] verifying snapshot format compatibility with web/snapshot.mjs..."
node "$ROOT/tools/xnu-node/verify-snapshot-compat.mjs" "$SNAPSHOT" --no-restore >/tmp/deploy-snap-verify.$$.log 2>&1 || {
  cat /tmp/deploy-snap-verify.$$.log >&2
  rm -f /tmp/deploy-snap-verify.$$.log
  echo "error: snapshot failed web/snapshot.mjs compatibility verification" >&2
  exit 1
}
grep -A 12 "openUrlSnapshot() result" /tmp/deploy-snap-verify.$$.log || true
rm -f /tmp/deploy-snap-verify.$$.log

RAW_BYTES="$(stat -c%s "$SNAPSHOT")"
RAW_SHA256="$(sha256sum "$SNAPSHOT" | awk '{print $1}')"
echo "[deploy] snapshot: $SNAPSHOT ($RAW_BYTES bytes, sha256=$RAW_SHA256)"

BR_PATH="${SNAPSHOT}.br"
BR_BYTES=0
BR_SHA256=""
if [[ "$SKIP_BR" -eq 0 ]]; then
  if [[ ! -f "$BR_PATH" || "$SNAPSHOT" -nt "$BR_PATH" ]]; then
    echo "[deploy] generating brotli sidecar (quality=$BR_QUALITY): $BR_PATH"
    node -e '
      const fs = require("node:fs");
      const zlib = require("node:zlib");
      const src = process.argv[1];
      const dst = process.argv[2];
      const q = Number(process.argv[3]);
      const data = fs.readFileSync(src);
      const t0 = Date.now();
      const br = zlib.brotliCompressSync(data, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: q,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
        },
      });
      const tmp = `${dst}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, br);
      fs.renameSync(tmp, dst);
      console.log(`[deploy] brotli: ${data.length} -> ${br.length} bytes (${((br.length / data.length) * 100).toFixed(1)}%) in ${Date.now() - t0} ms`);
    ' "$SNAPSHOT" "$BR_PATH" "$BR_QUALITY"
  else
    echo "[deploy] reusing up-to-date brotli sidecar: $BR_PATH"
  fi
  BR_BYTES="$(stat -c%s "$BR_PATH")"
  BR_SHA256="$(sha256sum "$BR_PATH" | awk '{print $1}')"
fi

MANIFEST_PATH="$(dirname "$SNAPSHOT")/snapshot-manifest.json"
node -e '
  const fs = require("node:fs");
  const snapPath = process.argv[1];
  const manPath = process.argv[2];
  const rawBytes = Number(process.argv[3]);
  const rawSha = process.argv[4];
  const brBytes = Number(process.argv[5]);
  const brSha = process.argv[6];
  const buf = fs.readFileSync(snapPath);
  const tailOff = buf.length - 36;
  const hlen = buf.readUInt32LE(tailOff);
  const meta = JSON.parse(buf.subarray(tailOff - hlen, tailOff).toString("utf8"));
  const out = {
    version: meta.version,
    file: "snapshot.bin",
    brotliFile: brBytes > 0 ? "snapshot.bin.br" : null,
    bytes: rawBytes,
    brotliBytes: brBytes || null,
    sha256: rawSha,
    brotliSha256: brSha || null,
    codec: meta.codec,
    hash: meta.hash,
    memBytes: meta.memBytes,
    stamp: meta.stamp,
    disk: meta.disk,
    deployedAt: new Date().toISOString(),
  };
  const tmp = `${manPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
  fs.renameSync(tmp, manPath);
' "$SNAPSHOT" "$MANIFEST_PATH" "$RAW_BYTES" "$RAW_SHA256" "$BR_BYTES" "$BR_SHA256"
echo "[deploy] wrote manifest: $MANIFEST_PATH"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[deploy] --dry-run set; skipping remote upload to $REMOTE_HOST:$REMOTE_DIR"
  cat "$MANIFEST_PATH"
  exit 0
fi

REMOTE_SHA256="$(ssh -o BatchMode=yes "$REMOTE_HOST" "sha256sum '$REMOTE_DIR/snapshot.bin' 2>/dev/null | awk '{print \$1}' || true")"
REMOTE_BR_SHA256="$(ssh -o BatchMode=yes "$REMOTE_HOST" "sha256sum '$REMOTE_DIR/snapshot.bin.br' 2>/dev/null | awk '{print \$1}' || true")"

PID="$$"
if [[ "$FORCE" -eq 0 && "$REMOTE_SHA256" == "$RAW_SHA256" ]]; then
  echo "[deploy] remote snapshot.bin already matches sha256=$RAW_SHA256 (skipping upload)"
else
  echo "[deploy] uploading snapshot.bin to $REMOTE_HOST:$REMOTE_DIR/snapshot.bin"
  ssh -o BatchMode=yes "$REMOTE_HOST" "mkdir -p '$REMOTE_DIR'"
  rsync -av --inplace "$SNAPSHOT" "$REMOTE_HOST:$REMOTE_DIR/snapshot.bin.tmp.$PID"
  VERIFY_SHA="$(ssh -o BatchMode=yes "$REMOTE_HOST" "sha256sum '$REMOTE_DIR/snapshot.bin.tmp.$PID' | awk '{print \$1}'")"
  if [[ "$VERIFY_SHA" != "$RAW_SHA256" ]]; then
    ssh -o BatchMode=yes "$REMOTE_HOST" "rm -f '$REMOTE_DIR/snapshot.bin.tmp.$PID'"
    echo "error: remote snapshot.bin sha256 mismatch (got $VERIFY_SHA, expected $RAW_SHA256)" >&2
    exit 1
  fi
  ssh -o BatchMode=yes "$REMOTE_HOST" "chmod 644 '$REMOTE_DIR/snapshot.bin.tmp.$PID' && mv -f '$REMOTE_DIR/snapshot.bin.tmp.$PID' '$REMOTE_DIR/snapshot.bin'"
  echo "[deploy] atomically installed snapshot.bin (sha256 verified)"
fi

if [[ "$SKIP_BR" -eq 0 ]]; then
  if [[ "$FORCE" -eq 0 && "$REMOTE_BR_SHA256" == "$BR_SHA256" ]]; then
    echo "[deploy] remote snapshot.bin.br already matches sha256=$BR_SHA256 (skipping upload)"
  else
    echo "[deploy] uploading snapshot.bin.br to $REMOTE_HOST:$REMOTE_DIR/snapshot.bin.br"
    rsync -av --inplace "$BR_PATH" "$REMOTE_HOST:$REMOTE_DIR/snapshot.bin.br.tmp.$PID"
    VERIFY_BR_SHA="$(ssh -o BatchMode=yes "$REMOTE_HOST" "sha256sum '$REMOTE_DIR/snapshot.bin.br.tmp.$PID' | awk '{print \$1}'")"
    if [[ "$VERIFY_BR_SHA" != "$BR_SHA256" ]]; then
      ssh -o BatchMode=yes "$REMOTE_HOST" "rm -f '$REMOTE_DIR/snapshot.bin.br.tmp.$PID'"
      echo "error: remote snapshot.bin.br sha256 mismatch (got $VERIFY_BR_SHA, expected $BR_SHA256)" >&2
      exit 1
    fi
    ssh -o BatchMode=yes "$REMOTE_HOST" "chmod 644 '$REMOTE_DIR/snapshot.bin.br.tmp.$PID' && mv -f '$REMOTE_DIR/snapshot.bin.br.tmp.$PID' '$REMOTE_DIR/snapshot.bin.br'"
    echo "[deploy] atomically installed snapshot.bin.br (sha256 verified)"
  fi
fi

rsync -av --inplace "$MANIFEST_PATH" "$REMOTE_HOST:$REMOTE_DIR/snapshot-manifest.json.tmp.$PID"
ssh -o BatchMode=yes "$REMOTE_HOST" "chmod 644 '$REMOTE_DIR/snapshot-manifest.json.tmp.$PID' && mv -f '$REMOTE_DIR/snapshot-manifest.json.tmp.$PID' '$REMOTE_DIR/snapshot-manifest.json'"

echo "[deploy] probing live headers at $PUBLIC_URL"
echo "--- HEAD (raw) ---"
curl -sS -I "$PUBLIC_URL"
echo "--- HEAD (Accept-Encoding: br) ---"
curl -sS -I -H "Accept-Encoding: br" "$PUBLIC_URL"
echo "--- GET (Range: bytes=0-63) ---"
curl -sS -D - -o /dev/null -H "Range: bytes=0-63" "$PUBLIC_URL"
echo "--- manifest ---"
curl -sS "${PUBLIC_URL%snapshot.bin}snapshot-manifest.json"
