#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
pi_root=${PI_ROOT:-../pi}
candidate=$(realpath "${PI_CANDIDATE:-build/pi}")
upstream=$(realpath "$pi_root/packages/coding-agent/dist/cli.js")
expected_revision=0d3807b86c1c1a1f2fd97c91e79192ce8fe3a327
if [[ $(git -C "$pi_root" rev-parse HEAD) != "$expected_revision" || ! -f $upstream ]]; then
    printf 'Need the pinned and built upstream Pi checkout; see docs/parity-adapter.md.\n' >&2
    exit 1
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/home" "$work/project"
cd -- "$work/project"
clean=(env -i "PATH=$PATH" "HOME=$work/home" NO_COLOR=1 PI_OFFLINE=1 OPENAI_API_KEY=offline-fixture)

count=0
check() {
    local expected=0 actual=0
    "${clean[@]}" node "$upstream" "$@" </dev/null >"$work/upstream.out" 2>"$work/upstream.err" || expected=$?
    "${clean[@]}" "$candidate" "$@" </dev/null >"$work/native.out" 2>"$work/native.err" || actual=$?
    if [[ $expected != "$actual" ]] ||
        ! diff -u "$work/upstream.out" "$work/native.out" ||
        ! diff -u "$work/upstream.err" "$work/native.err"; then
        printf 'Mismatch for %s (upstream status %s, native status %s)\n' "$*" "$expected" "$actual" >&2
        return 1
    fi
    count=$((count + 1))
}

check --help
check -h --no-extensions
check --version
check -v --mode json
check --thinking bad --version
check --mode bad --version
check --mode --help
check --tui-mode bad --version
check --use-theme --version
check --agent-dir
check --agent-dir "$work/agent" --version
check --name
check -bad --version
check --tools read,+edit --version
check -t '+mcp__*' --version
check --mode rpc -- @input.md
check --fork example --session another --resume --no-session
check --session-id abc -c
check --session-id ../bad
printf 'CLI parity: %d cases passed\n' "$count"
