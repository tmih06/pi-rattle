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
if [[ ${PI_SANITIZE_FFI:-0} == 1 ]]; then
    output+=-sanitized
fi

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    printf 'pi-rattle builds on Linux x86-64 only.\n' >&2
    exit 1
fi

mkdir -p build
work=$(mktemp -d build/pi.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT

link_native() {
    "$compiler" imports --crate-name pi --output "$work/imports.o" "$@"
    read -r -a curl_cflags <<<"${CURL_CFLAGS:-}"
    read -r -a curl_libs <<<"${CURL_LIBS:--lcurl}"
    read -r -a yaml_cflags <<<"${YAML_CFLAGS:-}"
    read -r -a yaml_libs <<<"${YAML_LIBS:--lyaml}"
    local sources=(native/http.c native/process.c native/session.c native/terminal.c native/yaml.c)
    local libs=("${curl_libs[@]}" "${yaml_libs[@]}")
    local quickjs_objects=()
    local sanitizer_flags=()
    if [[ ${PI_SANITIZE_FFI:-0} == 1 ]]; then
        sanitizer_flags=(-fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer -g)
    fi
    local fd=${PI_BUILD_FD:-$(command -v fd || command -v fdfind || true)}
    local rg=${PI_BUILD_RG:-$(command -v rg || true)}
    local asset asset_flags=()
    for asset in "$fd" "$rg"; do
        if [[ ! -x $asset || $(od -An -tx1 -N4 "$asset" | tr -d ' \n') != 7f454c46 ||
            $("$asset" --help) != *--no-require-git* ]]; then
            printf 'Need compatible native fd and rg executables (PI_BUILD_FD and PI_BUILD_RG); see README.md.\n' >&2
            exit 1
        fi
    done
    asset_flags+=("-DPI_BUILD_FD=\"$(realpath -- "$fd")\"" "-DPI_BUILD_RG=\"$(realpath -- "$rg")\"")
    if [[ $source == src/main.rt ]]; then
        local esbuild=${PI_BUILD_ESBUILD:-$(command -v esbuild || true)}
        if [[ ! -x $esbuild || $(od -An -tx1 -N4 "$esbuild" | tr -d ' \n') != 7f454c46 || $("$esbuild" --version) != 0.28.2 ]]; then
            printf 'Need the native Linux x86-64 esbuild 0.28.2 executable (PI_BUILD_ESBUILD); see README.md.\n' >&2
            exit 1
        fi
        asset_flags+=("-DPI_BUILD_ESBUILD=\"$(realpath -- "$esbuild")\"")
    fi
    local quickjs=${QUICKJS_ROOT:-../quickjs-ng} unit
    if [[ $(git -C "$quickjs" rev-parse HEAD 2>/dev/null) != 58bdcf0ce35594df30bf5cfbba3be8b454799cc0 ]]; then
        printf 'Need QuickJS-ng v0.12.1; see README.md.\n' >&2
        exit 1
    fi
    for unit in quickjs dtoa libregexp libunicode; do
        "${CC:-cc}" -std=c11 -O3 "${sanitizer_flags[@]}" -D_GNU_SOURCE -c "$quickjs/$unit.c" -o "$work/$unit.o"
        quickjs_objects+=("$work/$unit.o")
    done
    local extension_flags=()
    if [[ $source == src/main.rt ]]; then extension_flags+=(-DPI_WITH_EXTENSION_STRIPPER); fi
    "${CC:-cc}" -std=c11 -O3 "${sanitizer_flags[@]}" -D_GNU_SOURCE -Wall -Wextra -Werror -isystem "$quickjs" "${extension_flags[@]}" \
        -c native/extensions.c -o "$work/extensions.o"
    quickjs_objects+=("$work/extensions.o")
    "${CC:-cc}" -std=c11 -O3 "${sanitizer_flags[@]}" -D_GNU_SOURCE -Wall -Wextra -Werror -isystem "$quickjs" \
        -c native/regex.c -o "$work/regex.o"
    "${CC:-cc}" -std=c11 -O3 "${sanitizer_flags[@]}" -D_GNU_SOURCE -Wall -Wextra -Werror -isystem "$quickjs" \
        -c native/highlight.c -o "$work/highlight.o"
    quickjs_objects+=("$work/regex.o" "$work/highlight.o")
    libs+=(-lcrypto -lm -ldl -pthread)
    "${CC:-cc}" -c "${asset_flags[@]}" native/executables.S -o "$work/executables.o"
    "${CC:-cc}" -std=c11 -O3 "${sanitizer_flags[@]}" -Wall -Wextra -Werror "${curl_cflags[@]}" "${yaml_cflags[@]}" \
        "$work/imports.o" "${sources[@]}" "$work/executables.o" "${quickjs_objects[@]}" \
        "${libs[@]}" -o "$work/image"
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
    link_native "${objects[@]}" "$work/pi.object"
else
    compiler=${RATTLE_COMPILER:-"$rattle_root/build/rattle"}
    if [[ ! -x $compiler ]]; then
        printf 'Need the bootstrapped Rattle compiler; see README.md.\n' >&2
        exit 1
    fi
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
    link_native "$work/pi.object"
fi
mv -fT -- "$work/pi" "$output"
chmod +x "$output"
