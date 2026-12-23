#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
rattle_root=${RATTLE_ROOT:-../rattle/rattle}
compiler=${RATTLE_COMPILER:-"$rattle_root/build/rattle"}
library="$rattle_root/library"

mkdir -p build
work=$(mktemp -d build/tui-unit.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
"$compiler" build --unproved --crate-name tui_tests --library-crates core,os,access,heap,global,alloc,std \
    --output "$work/tui-tests" \
    "core=$library/core/src/lib.rt" \
    "os=$library/os/src/lib.rt,core" \
    "access=$library/access/src/lib.rt,core,os" \
    "heap=$library/heap/src/lib.rt,core,access,os" \
    "global=$library/global/src/lib.rt,core" \
    "alloc=$library/alloc/src/lib.rt,core,global" \
    "std=$library/std/src/lib.rt,core,os,access,heap,global,alloc" \
    editor_source=src/tui_editor_lib.rt,core,std \
    tui_tests=tests/tui-editor.rt,core,std,editor_source
"$work/tui-tests"
