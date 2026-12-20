#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mkdir -p build
work=$(mktemp -d build/preflight.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
for module in src/*.rt; do
    sed -e '/^#!\[dialect(Rust)\]$/d' -e '/^#\[derive(Drop)\]$/d' -e 's/ + Drop>/>/' "$module" >"$work/$(basename "$module" .rt).rs"
done
sed -i 's/io::write_all(1, json::stringify_record(\&frame).as_bytes()).map_err(|_| "event write failed")/crate::write(1, \&json::stringify_record(\&frame)).then_some(()).ok_or("event write failed")/' "$work/agent.rs"
sed -i -e 's/^fn main() -> u8 {/fn run() -> u8 {/' \
    -e 's/env::try_args()/std::result::Result::<_, ()>::Ok(env::args().collect::<Vec<String>>().into_iter())/' \
    -e '/^fn write(fd: u32, text: \&str) -> bool {$/,$d' "$work/main.rs"
printf '%s\n' \
    'fn main() { std::process::exit(run() as i32); }' \
    'fn write(fd: u32, text: &str) -> bool {' \
    '    use io::Write;' \
    '    if fd == 1 { io::stdout().write_all(text.as_bytes()).is_ok() }' \
    '    else { io::stderr().write_all(text.as_bytes()).is_ok() }' \
    '}' \
    'fn status(written: bool) -> u8 { if written { 0 } else { 1 } }' \
    'fn error(message: &str) -> u8 { eprintln!("Error: {message}"); 1 }' >>"$work/main.rs"
read -r -a curl_cflags <<<"${CURL_CFLAGS:-}"
read -r -a curl_libs <<<"${CURL_LIBS:--lcurl}"
link=()
for source in http process session; do
    "${CC:-cc}" -std=c11 "${curl_cflags[@]}" -c "native/$source.c" -o "$work/$source.o"
    link+=(-C "link-arg=$work/$source.o")
done
for flag in "${curl_libs[@]}"; do
    link+=(-C "link-arg=$flag")
done
rustc --edition 2024 -A dead_code "${link[@]}" "$work/main.rs" -o "$work/pi"
rustc --test --edition 2024 -A dead_code "${link[@]}" "$work/main.rs" -o "$work/unit-tests"
"$work/unit-tests"
PI_CANDIDATE="$PWD/$work/pi" tests/cli-parity.sh
