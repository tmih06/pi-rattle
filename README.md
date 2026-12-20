# pi-rattle

This repository contains a Linux x86-64 Rattle port in progress of the Pi coding-agent harness.

| Area | Current state |
| --- | --- |
| CLI | Argument parsing, help, version, and selected input diagnostics; no agent execution. |
| Data and settings | JSON/JSONL codec, scoped settings reads and writes with Pi-compatible lock directories, selected legacy migrations, and persisted project trust with ancestor lookup. CLI approval flags remain session-only; interactive trust prompts are not implemented. |
| Parity | 19 native CLI differential cases against pinned Pi. [Native simulations](docs/parity-adapter.md): 106/569 credited, 236 uncredited Vitest passes, 226 failed, 1 upstream skip (119 files). |
| Providers | Faux model registry, literal and callback-based response FIFO, SSE decoding, and libcurl HTTP/TLS transport. The simulation binary streams text deltas from OpenAI-compatible, Anthropic, and Google SSE endpoints. No release CLI integration. |
| Agent | Live faux text, thinking, and tool-call deltas, steer/follow-up queueing, abortable faux streams and retries, and tool dispatch with results and subsequent agent turns. |
| Built-in tools | Initial native text read/write/edit, directory listing, ripgrep search, fd find, and bash execution in the simulation binary. Output/UI parity, image reads and interactive subprocess cancellation are incomplete. |
| Sessions | Version 3 JSONL journals, resume, branch selection and fork, model selection, shell transcript entries, model-generated manual and usage-threshold compaction, and one compact-and-retry attempt for recognized explicit context overflow errors in the simulation binary. Full compaction parity and release CLI integration remain incomplete. |
| RPC, TUI, MCP, codemode | Not implemented. |

## Build

Use Bash, a C compiler and archiver, and a Rattle checkout at revision `3237c1496bb7566637d2bacf51c67d8c984d4e56`. The default checkout location is `../rattle`, relative to this repository:

```sh
git clone https://github.com/anthropics/rattle ../rattle
git -C ../rattle switch --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
(cd ../rattle/antt && rustup target add x86_64-unknown-linux-musl)
(cd ../rattle/rattle && ./bootstrap.sh)
./build.sh
./tests/cli-parity.sh
```

The build script targets `build/pi` and requests Rattle `-O3 --whole-program --no-fallback`. The executable is an unproved build; it carries no Rattle verification claim. Set `RATTLE_ROOT` to the directory containing Rattle's `library/` and `build/` if the checkout is elsewhere, or `RATTLE_COMPILER` to override the compiler path.

The pinned compiler completed bootstrap with byte-identical Stage 4 and 5 binaries. Both the CLI and the separate libcurl-linked simulation binary built with the self-hosted compiler and passed their CLI and offline provider fixtures, respectively.

The CLI test needs a built [pinned Pi checkout](docs/parity-adapter.md), by default in `../pi`. While the full compiler is bootstrapping, `./tests/rust-preflight.sh` checks source behavior with Rust's standard library; it does not verify native Rattle compilation. Set `RATTLE_BOOTSTRAP_LIB_DIR` to Rattle's `build/stage2` after its standard library artifacts are available to build the CLI with the Stage 1 compiler, without optimization.

Run `./build.sh --simulation && ./tests/simulation-parity.sh` to measure the upstream suite against the separate native test binary. The runner exits 1 for simulation failures or uncredited passes. It writes the full report to `build/simulation-results.json` and the uncredited case inventory to `build/simulation-uncredited.json`.

The simulation build needs libcurl and libyaml development headers and libraries (on Ubuntu, `libcurl4-openssl-dev` and `libyaml-dev`); `CURL_CFLAGS`, `CURL_LIBS`, `YAML_CFLAGS`, and `YAML_LIBS` override the compiler and linker flags. With that binary, `node tests/faux-parity.mjs` checks the faux registry and queue, `node tests/sse-parity.mjs` compares the decoder to pinned Pi, and `node tests/http-parity.mjs` and `node tests/provider-parity.mjs` run loopback HTTP/SSE fixtures. `node tests/tools-parity.mjs` exercises the built-ins and requires bash, ripgrep (`rg`) and `fd` on PATH.

`./tests/ffi-build.sh && ./tests/ffi-smoke.sh` requests an independent optimized C archive linkage smoke test with the full compiler. With `RATTLE_BOOTSTRAP_LIB_DIR` and an explicit Stage 1 `RATTLE_COMPILER`, the smoke test exercises C linkage without Rattle optimization.
