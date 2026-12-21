#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# 用法 / Usage:
#   bash install.sh /path/to/SillyTavern              install
#   bash install.sh --uninstall /path/to/SillyTavern  remove again
set -euo pipefail

USAGE="usage: bash install.sh [--uninstall] /path/to/SillyTavern"
MODE=install
if [ "${1:-}" = "--uninstall" ]; then
    MODE=uninstall
    shift
fi
if [ $# -ne 1 ] || [ -z "$1" ]; then
    echo "$USAGE" >&2
    exit 1
fi
ST="$1"

HERE="$(cd "$(dirname "$0")" && pwd)"
PATCH="$HERE/patches/sillytavern-1.19.1-agy-acp.patch"
# Backend files copied into SillyTavern as they are (the patch only wires agy-acp.js in).
JS_FILES="agy-acp.js agy-acp-context.js"
JS_DIR="src/endpoints/backends"
EXPECTED_VERSION="1.19.1"

die() { echo "ERROR: $*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required (used for 'git apply')"
[ -f "$PATCH" ] || die "run this script from a full copy of the sillytavern-agy-acp repo"
for f in $JS_FILES; do
    [ -f "$HERE/$JS_DIR/$f" ] || die "run this script from a full copy of the sillytavern-agy-acp repo (missing $JS_DIR/$f)"
done
[ -f "$ST/server.js" ] && [ -f "$ST/src/constants.js" ] || die "not a SillyTavern folder: $ST"
ST_ABS="$(cd "$ST" && pwd -P)"
cd "$ST_ABS"

# If SillyTavern is a plain folder inside some other git repository, 'git apply' would resolve
# paths against that outer repo and silently skip every file. Stop git from looking above ST.
GIT_CEILING_DIRECTORIES="$(dirname "$ST_ABS")"
export GIT_CEILING_DIRECTORIES

is_patched() { grep -q "agy_acp" src/constants.js; }
remove_js() { local f; for f in $JS_FILES; do rm -f "$JS_DIR/$f"; done; }
present_js() { local f; for f in $JS_FILES; do if [ -e "$JS_DIR/$f" ]; then echo "$JS_DIR/$f"; fi; done; }

# 'git apply' is not atomic when a write fails half-way, so keep a copy of every file the patch touches.
BACKUP=""
cleanup_backup() { if [ -n "$BACKUP" ]; then rm -rf "$BACKUP"; fi; }
trap cleanup_backup EXIT
backup_files() {
    BACKUP="$(mktemp -d)"
    while IFS= read -r f; do
        mkdir -p "$BACKUP/$(dirname "$f")"
        cp -p "$f" "$BACKUP/$f"
    done < <(sed -n 's#^+++ b/##p' "$PATCH")
}
restore_files() {
    local failed=0
    while IFS= read -r f; do
        rm -f "$f" 2>/dev/null || true
        cp -p "$BACKUP/$f" "$f" 2>/dev/null || failed=1
    done < <(sed -n 's#^+++ b/##p' "$PATCH")
    if [ "$failed" -ne 0 ]; then
        local keep="$BACKUP"
        BACKUP=""   # keep it for the user
        echo "ERROR: could not restore every file. Original copies are in $keep" >&2
    fi
}

if [ "$MODE" = "uninstall" ]; then
    if git apply -R --check "$PATCH" 2>/dev/null; then
        backup_files
        if ! git apply -R "$PATCH"; then
            restore_files
            die "reverse patch failed; the patched files were restored. Nothing was changed."
        fi
        remove_js
        if is_patched; then
            die "reverse patch ran but src/constants.js still mentions agy_acp — please check the files by hand"
        fi
        echo "AGY ACP (Native) removed. Restart SillyTavern."
    elif ! is_patched; then
        LEFT="$(present_js)"
        if [ -n "$LEFT" ]; then
            remove_js
            echo "Patch was not applied; removed leftover files:" $LEFT
        else
            echo "AGY ACP (Native) is not installed in $ST_ABS — nothing to do."
        fi
    else
        die "the patched files were changed after installing, so the patch can't be reversed automatically. Revert them by hand (e.g. 'git checkout -- .' in a git checkout) and delete $JS_DIR/agy-acp.js and $JS_DIR/agy-acp-context.js."
    fi
    if [ -d data/_agy-acp ]; then
        echo "Note: data/_agy-acp/ (isolated agy home + workdir, contains a link to your agy login) was left in place; delete it if you no longer need it."
    fi
    exit 0
fi

# ---- install ----
VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -n 1)"
if [ "$VERSION" != "$EXPECTED_VERSION" ]; then
    echo "WARNING: this patch was made for SillyTavern $EXPECTED_VERSION, found ${VERSION:-unknown}. Trying anyway; it may not apply." >&2
fi

LEFT="$(present_js)"
[ -z "$LEFT" ] || die "$(echo $LEFT) already exists — already installed? Run with --uninstall first."
if is_patched; then
    die "src/constants.js already mentions agy_acp — already patched? Run with --uninstall first."
fi

git apply --check "$PATCH" || die "the patch does not apply to this SillyTavern tree (version or local changes). Nothing was changed."

backup_files
# Copy the backend first so the patched import never points at a missing file; undo it if the patch fails.
for f in $JS_FILES; do
    cp "$HERE/$JS_DIR/$f" "$JS_DIR/$f" || { remove_js; die "could not copy $JS_DIR/$f; nothing else was changed."; }
done
if ! git apply "$PATCH"; then
    restore_files
    remove_js
    die "git apply failed; restored the original files and removed the backend files."
fi
if ! is_patched; then
    restore_files
    remove_js
    die "git apply reported success but src/constants.js is unchanged (patch was not applied). Rolled back."
fi

echo "AGY ACP (Native) installed into $ST_ABS. Restart SillyTavern."
