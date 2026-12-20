#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
rattle_root=${RATTLE_ROOT:-../rattle/rattle}
compiler=${RATTLE_COMPILER:-"$rattle_root/build/rattle"}
core="$rattle_root/library/core/src/lib.rt"

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    printf 'pi-rattle builds on Linux x86-64 only.\n' >&2
    exit 1
fi
if [[ ! -x $compiler || ! -f $core ]]; then
    printf 'Need the bootstrapped Rattle compiler and core sources; see README.md.\n' >&2
    exit 1
fi

mkdir -p build
work=$(mktemp -d build/pi.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT

objects=("$work/pi.object")
if [[ -n ${RATTLE_BOOTSTRAP_LIB_DIR:-} ]]; then
    libs=core,os,access,heap,global,alloc,std
    core_artifacts="$RATTLE_BOOTSTRAP_LIB_DIR/core"
    "$compiler" object --baseline --crate-name pi --library-crates "$libs" \
        --interface "$core_artifacts.interface" --codegen-interface "$core_artifacts.codegen-interface" \
        --output "$work/pi.object" tests/ffi.rt
    objects=("$core_artifacts.object" "${objects[@]}")
else
    "$compiler" interface --crate-name core --library-crates core \
        --output "$work/core.rti" --codegen-output "$work/core.rtc" "$core"
    "$compiler" bodies --crate-name core --library-crates core \
        --output "$work/core.bodies" "$core"
    "$compiler" bodies --crate-name pi --library-crates core \
        --interface "$work/core.rti" --codegen-interface "$work/core.rtc" \
        --output "$work/pi.bodies" tests/ffi.rt
    "$compiler" object --crate-name pi --library-crates core -O3 --whole-program --no-fallback \
        --output "$work/pi.object" "$work/pi.bodies" "$work/core.bodies"
fi
"$compiler" imports --crate-name pi --output "$work/imports.o" "${objects[@]}"

"${CC:-cc}" -std=c11 -O3 -Wall -Wextra -Werror -c native/output.c -o "$work/output.o"
"${AR:-ar}" rcs "$work/libpi_output.a" "$work/output.o"
"${CC:-cc}" "$work/imports.o" "$work/libpi_output.a" -o "$work/image"
"$compiler" link --unproved --crate-name pi --image "$work/image" \
    --output "$work/pi" "${objects[@]}"
mv -fT -- "$work/pi" build/pi-ffi
chmod +x build/pi-ffi
