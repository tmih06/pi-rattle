#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
rattle_root=${RATTLE_ROOT:-../rattle/rattle}
library_crates=core,os,access,heap,global,alloc,std
case ${1:-} in
    '') source=src/main.rt; output=build/pi ;;
    --simulation) source=src/simulation.rt; output=build/pi-simulation ;;
    *) printf 'Usage: %s [--simulation]\n' "$0" >&2; exit 2 ;;
esac

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    printf 'pi-rattle builds on Linux x86-64 only.\n' >&2
    exit 1
fi

mkdir -p build
work=$(mktemp -d build/pi.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT

if [[ -n ${RATTLE_BOOTSTRAP_LIB_DIR:-} ]]; then
    compiler=${RATTLE_COMPILER:-"$rattle_root/build/stage1/bootstrap"}
    dependencies=()
    objects=()
    for crate in ${library_crates//,/ }; do
        path="$RATTLE_BOOTSTRAP_LIB_DIR/$crate"
        dependencies+=(--interface "$path.interface" --codegen-interface "$path.codegen-interface")
        objects+=("$path.object")
    done
    "$compiler" object --baseline --crate-name pi --library-crates "$library_crates" \
        "${dependencies[@]}" --output "$work/pi.object" "$source"
    "$compiler" link --unproved --crate-name pi --library-crates "$library_crates" \
        --output "$work/pi" "${objects[@]}" "$work/pi.object"
else
    compiler=${RATTLE_COMPILER:-"$rattle_root/build/rattle"}
    if [[ ! -x $compiler ]]; then
        printf 'Need the bootstrapped Rattle compiler; see README.md.\n' >&2
        exit 1
    fi
    "$compiler" build --unproved -O3 --whole-program --no-fallback \
        --crate-name pi --library-crates "$library_crates" --output "$work/pi" \
        "core=$rattle_root/library/core/src/lib.rt" \
        "os=$rattle_root/library/os/src/lib.rt,core" \
        "access=$rattle_root/library/access/src/lib.rt,core,os" \
        "heap=$rattle_root/library/heap/src/lib.rt,core,access,os" \
        "global=$rattle_root/library/global/src/lib.rt,core" \
        "alloc=$rattle_root/library/alloc/src/lib.rt,core,global" \
        "std=$rattle_root/library/std/src/lib.rt,core,access,alloc,global,heap,os" \
        "pi=$source,core,std"
fi
mv -fT -- "$work/pi" "$output"
chmod +x "$output"
