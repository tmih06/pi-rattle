#!/usr/bin/env bash
# Builds build/preflight/pi and build/preflight/pi-simulation with rustc, which reads the Rust dialect after small
# changes. This checks behavior without the Rattle compiler. It does not show that Rattle compiles the sources.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
quickjs=$(realpath "${QUICKJS_ROOT:-../quickjs-ng}")
fd=$(realpath "${PI_BUILD_FD:-$(command -v fd || command -v fdfind)}")
rg=$(realpath "${PI_BUILD_RG:-$(command -v rg)}")
esbuild=$(realpath "${PI_BUILD_ESBUILD:-$(command -v esbuild)}")
work=build/preflight
rm -rf -- "$work/src"
mkdir -p "$work/src" "$work/objects/main" "$work/objects/simulation"
cp -r src/. "$work/src/"
rm "$work"/src/*.rt

for module in src/*.rt; do
    sed -e '/^#!\[dialect(Rust)\]$/d' -e '/^#\[derive(Drop)\]$/d' -e 's/ + Drop>/>/' \
        -e 's/^use std::io;/use crate::shim_io as io;/' \
        -e 's/^use std::env;/use crate::shim_env as env;/' \
        -e 's/^use std::{env, io};/use crate::{shim_env as env, shim_io as io};/' \
        -e 's/^use std::{env, fs, io};/use std::fs; use crate::{shim_env as env, shim_io as io};/' \
        -e 's/^use std::io::{self, IsTerminal};/use crate::shim_io::{self as io, IsTerminal};/' \
        -e 's/^use std::rc::RcSlice;/type RcSlice<T> = std::rc::Rc<[T]>;/' \
        -e 's/^fn main() -> u8/fn run() -> u8/' "$module" >"$work/src/$(basename "$module" .rt).rs"
done
# What Rattle's library has and Rust's lacks.
for program in main simulation; do
    cat >>"$work/src/$program.rs" <<'RUST'

mod shim_io {
    pub use std::io::*;
    unsafe extern "C" { fn write(fd: i32, bytes: *const u8, size: usize) -> isize; }
    pub fn write_all(fd: u32, mut bytes: &[u8]) -> std::result::Result<(), Error> {
        while !bytes.is_empty() {
            let count = unsafe { write(fd as i32, bytes.as_ptr(), bytes.len()) };
            if count >= 0 { bytes = &bytes[count as usize..]; continue; }
            let error = Error::last_os_error();
            if error.kind() != ErrorKind::Interrupted { return Err(error); }
        }
        Ok(())
    }
}
mod shim_env {
    pub use std::env::*;
    pub fn try_args() -> std::result::Result<std::vec::IntoIter<String>, ()> { Ok(args().collect::<Vec<_>>().into_iter()) }
}
fn main() { std::process::exit(run() as i32) }
RUST
done

read -r -a curl_cflags <<<"${CURL_CFLAGS:-}"
read -r -a curl_libs <<<"${CURL_LIBS:--lcurl}"
read -r -a yaml_cflags <<<"${YAML_CFLAGS:-}"
read -r -a yaml_libs <<<"${YAML_LIBS:--lyaml}"
compile() { "${CC:-cc}" -std=c11 -O2 -D_GNU_SOURCE "${curl_cflags[@]}" "${yaml_cflags[@]}" -isystem "$quickjs" -c "$@"; }
for unit in quickjs dtoa libregexp libunicode; do
    [ -e "$work/objects/$unit.o" ] || compile "$quickjs/$unit.c" -o "$work/objects/$unit.o" &
done
wait
for unit in http process session terminal yaml regex highlight; do compile -w "native/$unit.c" -o "$work/objects/$unit.o"; done
compile -DPI_WITH_EXTENSION_STRIPPER native/extensions.c -o "$work/objects/main/extensions.o"
compile native/extensions.c -o "$work/objects/simulation/extensions.o"
tools=("-DPI_BUILD_FD=\"$fd\"" "-DPI_BUILD_RG=\"$rg\"")
"${CC:-cc}" -c "${tools[@]}" "-DPI_BUILD_ESBUILD=\"$esbuild\"" native/executables.S -o "$work/objects/main/executables.o"
"${CC:-cc}" -c "${tools[@]}" native/executables.S -o "$work/objects/simulation/executables.o"

build() {
    local link=() item
    for item in "$work"/objects/*.o "$work/objects/$1"/*.o "${curl_libs[@]}" "${yaml_libs[@]}" -lcrypto -lm; do
        link+=(-C "link-arg=$item")
    done
    rustc --edition 2024 -A warnings -C opt-level=1 -C codegen-units=4 -C "incremental=$work/incremental-$1" "${link[@]}" \
        "$work/src/$1.rs" -o "$work/$2"
}
build simulation pi-simulation &
simulation=$!
build main pi
wait "$simulation"
printf 'Built %s and %s\n' "$work/pi" "$work/pi-simulation"
