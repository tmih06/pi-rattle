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

link_simulation() {
    "$compiler" imports --crate-name pi --output "$work/imports.o" "$@"
    read -r -a curl_cflags <<<"${CURL_CFLAGS:-}"
    read -r -a curl_libs <<<"${CURL_LIBS:--lcurl}"
    read -r -a yaml_cflags <<<"${YAML_CFLAGS:-}"
    read -r -a yaml_libs <<<"${YAML_LIBS:--lyaml}"
    "${CC:-cc}" -std=c11 -O3 -Wall -Wextra -Werror "${curl_cflags[@]}" "${yaml_cflags[@]}" \
        "$work/imports.o" native/http.c native/process.c native/session.c native/yaml.c \
        "${curl_libs[@]}" "${yaml_libs[@]}" -o "$work/image"
    "$compiler" link --unproved --crate-name pi --library-crates "$library_crates" \
        --image "$work/image" --output "$work/pi" "$@"
}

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
    if [[ $source == src/simulation.rt ]]; then
        link_simulation "${objects[@]}" "$work/pi.object"
    else
        "$compiler" link --unproved --crate-name pi --library-crates "$library_crates" \
            --output "$work/pi" "${objects[@]}" "$work/pi.object"
    fi
else
    compiler=${RATTLE_COMPILER:-"$rattle_root/build/rattle"}
    if [[ ! -x $compiler ]]; then
        printf 'Need the bootstrapped Rattle compiler; see README.md.\n' >&2
        exit 1
    fi
    if [[ $source == src/simulation.rt ]]; then
        bodies=()
        compile_crate() {
            local name=$1 source=$2 dep
            local interfaces=()
            shift 2
            for dep; do
                interfaces+=(--interface "$work/$dep.rti" --codegen-interface "$work/$dep.rtc")
            done
            "$compiler" interface --crate-name "$name" --library-crates "$library_crates" \
                "${interfaces[@]}" --output "$work/$name.rti" --codegen-output "$work/$name.rtc" "$source"
            "$compiler" bodies --crate-name "$name" --library-crates "$library_crates" \
                "${interfaces[@]}" --output "$work/$name.bodies" "$source"
            bodies+=("$work/$name.bodies")
        }
        library="$rattle_root/library"
        compile_crate core "$library/core/src/lib.rt"
        compile_crate os "$library/os/src/lib.rt" core
        compile_crate access "$library/access/src/lib.rt" core os
        compile_crate heap "$library/heap/src/lib.rt" core access os
        compile_crate global "$library/global/src/lib.rt" core
        compile_crate alloc "$library/alloc/src/lib.rt" core global
        compile_crate std "$library/std/src/lib.rt" core os access heap global alloc
        compile_crate pi "$source" core std
        "$compiler" object --crate-name pi --library-crates "$library_crates" \
            -O3 --whole-program --no-fallback --output "$work/pi.object" "$work/pi.bodies" "${bodies[@]:0:${#bodies[@]}-1}"
        link_simulation "$work/pi.object"
    else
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
fi
mv -fT -- "$work/pi" "$output"
chmod +x "$output"
