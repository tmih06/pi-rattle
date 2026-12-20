#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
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

"$compiler" interface --crate-name core --library-crates core \
    --output "$work/core.interface" --codegen-output "$work/core.codegen-interface" "$core"
"$compiler" bodies --crate-name core --library-crates core \
    --output "$work/core.bodies" "$core"
"$compiler" bodies --crate-name pi --library-crates core \
    --interface "$work/core.interface" --codegen-interface "$work/core.codegen-interface" \
    --output "$work/pi.bodies" src/main.rt
"$compiler" object --crate-name pi --library-crates core -O3 --whole-program --no-fallback \
    --output "$work/pi.object" "$work/pi.bodies" "$work/core.bodies"
"$compiler" imports --crate-name pi --output "$work/imports.o" "$work/pi.object"

"${CC:-cc}" -std=c11 -O3 -Wall -Wextra -Werror -c native/output.c -o "$work/output.o"
"${AR:-ar}" rcs "$work/libpi_output.a" "$work/output.o"
"${CC:-cc}" "$work/imports.o" "$work/libpi_output.a" -o "$work/image"
"$compiler" link --unproved --crate-name pi --image "$work/image" \
    --output "$work/pi" "$work/pi.object"
mv -fT -- "$work/pi" build/pi
