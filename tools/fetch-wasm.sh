#!/usr/bin/env bash
# Fetch (or build) the browser toolchain blobs served under /static/wasm/.
#
# Artifacts needed at runtime:
#   static/wasm/zig.wasm       - Zig compiler (wasm32-wasi, upstream zigtools/playground)
#   static/wasm/zls.wasm       - ZLS language server (wasm32-wasi, optional but recommended)
#   static/wasm/compiler_rt.o  - prebuilt compiler-rt object linked by zig-worker
#   static/wasm/zig.tar.gz     - lib/std tarball consumed by zig-worker
#
# Two modes:
#   1. Prebuilt download (fast, recommended for deploys):
#        WASM_BASE_URL=https://example.com/play-wasm tools/fetch-wasm.sh
#      expects $WASM_BASE_URL/{zig.wasm,zls.wasm,compiler_rt.o,zig.tar.gz,SHA256SUMS}
#   2. Local build from upstream source (slow, first time ~10-30 min):
#        tools/fetch-wasm.sh --build [zig-version]
#      clones zigtools/playground at the pinned rev and runs `zig build`.
#      The optional zig-version (e.g. 0.17.1) selects which Zig release the
#      *browser* compiler is built from, overriding the rev's pinned Zig
#      dependency. Without it, the pinned rev's own Zig is used.
#      NOTE: zls.wasm always stays on the rev's pinned ZLS (patch-level skew
#      with the compiler is harmless for completion/diagnostics).
#
# The backend works without these files (fmt/share/ziglings keep working);
# only the browser "Run" button (and ZLS assistance) needs them. If they are
# missing, Run shows a hint instead of failing silently.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="static/wasm"
PINNED_REV="${PLAYGROUND_REV:-60baeb6b2bba8686adb8557d9484688ff9106862}"
UPSTREAM="https://github.com/zigtools/playground"
ZIG_SOURCE="https://codeberg.org/ziglang/zig"

MODE="download"
ZIG_VERSION=""
case "${1:-}" in
  --build) MODE="build"; ZIG_VERSION="${2:-}" ;;
  --build=*) MODE="build"; ZIG_VERSION="${1#--build=}" ;;
esac

mkdir -p "$OUT"

if [ "$MODE" != "build" ]; then
  if [ -z "${WASM_BASE_URL:-}" ]; then
    cat >&2 <<EOF
No WASM_BASE_URL set and --build not requested. Nothing downloaded.

To build locally (slow):   tools/fetch-wasm.sh --build [zig-version]
                             (needs zig >= 0.17.0; 0.17.1 works fine.
                              zig-version selects the *browser* compiler,
                              e.g. --build 0.17.1; default is the rev's own)
To download prebuilt blobs: WASM_BASE_URL=<url> tools/fetch-wasm.sh

The server runs fine without these files; only in-browser Run/ZLS need them.
EOF
    exit 0
  fi
  echo "Downloading prebuilt wasm bundle from $WASM_BASE_URL ..."
  for f in zig.wasm zls.wasm compiler_rt.o zig.tar.gz SHA256SUMS; do
    curl -fL "$WASM_BASE_URL/$f" -o "$OUT/$f"
  done
  (cd "$OUT" && sha256sum -c SHA256SUMS)
  echo "OK: $(ls -la "$OUT")"
  exit 0
fi

# ---- local build (host zig >= 0.17.0 is fine; it only compiles the
# pinned upstream sources, whose own minimum is 0.17.0) ----
NEED_ZIG="0.17.0"
if ! command -v zig >/dev/null; then
  echo "error: zig not found (need >= $NEED_ZIG)" >&2; exit 1
fi
echo "Using: $(zig version) (minimum $NEED_ZIG)"

# Resolve an optional Zig version override BEFORE cloning, so typos and
# unknown tags fail fast without a 15 MB download.
ZIG_URL=""
ZIG_HASH=""
if [ -n "$ZIG_VERSION" ]; then
  case "$ZIG_VERSION" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "error: bad zig version '$ZIG_VERSION' (want e.g. 0.17.1)" >&2; exit 1 ;;
  esac
  echo "Resolving zig release $ZIG_VERSION ..."
  # Annotated tags point at a tag object, not a commit: ask for the peeled
  # ref first, fall back to the plain ref (lightweight tags).
  commit="$(git ls-remote "$ZIG_SOURCE" "refs/tags/$ZIG_VERSION^{}" | cut -f1 | head -n1 || true)"
  if [ -z "$commit" ]; then
    commit="$(git ls-remote "$ZIG_SOURCE" "refs/tags/$ZIG_VERSION" | cut -f1 | head -n1 || true)"
  fi
  if [ -z "$commit" ]; then
    echo "error: no such zig release tag: $ZIG_VERSION" >&2; exit 1
  fi
  ZIG_URL="git+$ZIG_SOURCE?ref=$ZIG_VERSION#$commit"
  echo "Fetching zig package hash for $ZIG_URL ..."
  ZIG_HASH="$(zig fetch "$ZIG_URL")" || exit 1
  if [ -z "$ZIG_HASH" ]; then
    echo "error: zig fetch returned empty hash" >&2; exit 1
  fi
  echo "Will build browser toolchain from zig $ZIG_VERSION ($commit)"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone --depth 1 --rev "$PINNED_REV" "$UPSTREAM" "$TMP/pg" 2>/dev/null \
  || { git clone "$UPSTREAM" "$TMP/pg"; git -C "$TMP/pg" checkout "$PINNED_REV"; }
cd "$TMP/pg"

# Apply the Zig version override: patch the rev's pinned Zig dependency and
# stamp the guest compiler version (what `Run` prints for builtin.zig_version).
if [ -n "$ZIG_VERSION" ]; then
  esc() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }
  ZON="build.zig.zon"
  OLD_URL="$(sed -n '/^[[:space:]]*\.zig = \.{/,/},/p' "$ZON" | grep -o 'git+[^"]*' | head -n1 || true)"
  OLD_HASH="$(sed -n '/^[[:space:]]*\.zig = \.{/,/},/p' "$ZON" | grep -o '"zig-[^"]*"' | tr -d '"' | head -n1 || true)"
  if [ -z "$OLD_URL" ] || [ -z "$OLD_HASH" ]; then
    echo "error: could not locate .zig dependency in $ZON" >&2; exit 1
  fi
  sed -i "/^[[:space:]]*\.zig = \.{/,/},/ s|$(esc "$OLD_URL")|$(esc "$ZIG_URL")|" "$ZON"
  sed -i "/^[[:space:]]*\.zig = \.{/,/},/ s|$(esc "$OLD_HASH")|$(esc "$ZIG_HASH")|" "$ZON"
  grep -A2 '^[[:space:]]*\.zig = \.{' "$ZON" | head -n3
  if grep -q 'version-string.*@as(\[\]const u8, "0\.17\.' build.zig; then
    sed -i '/version-string/s/"0\.17\.[0-9][0-9]*"/"'"$ZIG_VERSION"'"/' build.zig
  else
    echo "warning: version-string line not found in build.zig; guest may report old version" >&2
  fi
  grep -n 'version-string' build.zig | head -n3 || true
  echo "NOTE: zls.wasm stays on the rev's pinned ZLS (no 0.17.1 tag exists); patch-level skew is harmless."
fi
if command -v wasm-opt >/dev/null; then
  zig build -Drelease -Dwasm-opt 2>&1 | tail -5 || zig build -Drelease 2>&1 | tail -5
else
  zig build -Drelease 2>&1 | tail -5
fi
cd - >/dev/null

copy_first() {
  local pattern="$1" dest="$2"
  local found
  found="$(find "$TMP/pg/zig-out" -name "$pattern" | head -1)"
  if [ -z "$found" ]; then echo "error: built artifact '$pattern' not found under zig-out" >&2; exit 1; fi
  cp "$found" "$dest"
  echo "copied $found -> $dest"
}

copy_first "zig.wasm" "$OUT/zig.wasm"
copy_first "zls.wasm" "$OUT/zls.wasm"
copy_first "compiler_rt*" "$OUT/compiler_rt.o"
copy_first "zig.tar.gz" "$OUT/zig.tar.gz"
(cd "$OUT" && sha256sum zig.wasm zls.wasm compiler_rt.o zig.tar.gz > SHA256SUMS)
ls -la "$OUT"
echo "Done. Restart play-zig; /static/wasm/* is served with immutable caching."
