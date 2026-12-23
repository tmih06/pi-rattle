#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
actual=$(build/pi-ffi)
expected='pi-rattle: Phase 1 native skeleton'
if [[ $actual != "$expected" ]]; then
    printf 'Expected FFI banner, got: %s\n' "$actual" >&2
    exit 1
fi
printf '%s\n' "$actual"
