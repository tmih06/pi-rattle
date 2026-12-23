# pi-rattle

This repository contains a Linux x86-64 Rattle port in progress of the Pi coding-agent harness.

| Area | Current state |
| --- | --- |
| CLI | Argument parsing, help, version, and selected input diagnostics. Single-prompt text print supports native built-in tool turns with OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini. JSON print emits a session header and agent events; OpenAI and Anthropic JSON output is covered by the differential. |
| Data and settings | JSON/JSONL codec, scoped settings reads and writes with Pi-compatible lock directories, selected legacy migrations, and persisted project trust with ancestor lookup. Native context-file discovery loads global and ancestor instructions into release prompts and honors `--no-context-files`. CLI approval flags remain session-only; interactive trust prompts are not implemented. |
| Parity | 19 native CLI differential cases against pinned Pi. [Native simulations](docs/parity-adapter.md): 452/569 credited, 41 uncredited Vitest passes, 75 failed, 1 upstream skip (119 files). |
| Providers | OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini, with the same requests as Pi: reasoning, prompt caching, tool schemas and grammars, images, session routing, and each server's differences. Usage and cost, retries, and error messages match too. `tests/provider-parity.mjs` compares both sides over all 1,373 catalog models that use these APIs. Not ported: Bedrock, Vertex, Azure, Mistral, Codex, Copilot, and Pi's other APIs, Anthropic message threads and subscription sign-in, and the built-in model catalog. The faux model registry serves the simulation suite. |
| Agent | Live faux text, thinking, and tool-call deltas, steer/follow-up queueing, abortable faux streams and retries, and tool dispatch with results and subsequent agent turns. |
| Built-in tools | Initial native text read/write/edit, directory listing, ripgrep search, fd find, and bash execution. Release print exposes these tools with OpenAI Chat Completions, Anthropic Messages, and Google Gemini; output/UI parity, image reads and interactive subprocess cancellation are incomplete. |
| Sessions | Release agent-backed print and RPC support lazy version 3 JSONL persistence, default and configured session directories, `--continue`, exact and partial IDs, explicit cross-project paths, and `--fork`. Selecting a session by ID in another project prompts before forking it into the current project. Interactive `--resume` is not implemented. The simulation binary also supports branch selection and fork, shell transcript entries, manual and threshold compaction, and one compact-and-retry attempt after recognized context overflow errors. |
| RPC | The release supports sequential prompts, message queries, journal entries, tree, fork messages, session statistics, session naming, creating, forking, and cloning saved and in-memory sessions, switching to a saved session across projects, persisted queue modes, and idle steering, follow-up, and queue clearing. It also handles state reads, abort, steering, follow-up, concurrent prompt queueing, and queue clearing during active HTTP provider requests, and retry backoff cancellation. A Bash command started while idle streams output, records its result in session history, and can be cancelled with `abort_bash`. It can list and select configured authenticated models, cycle the unscoped catalog, and list, set, and cycle model-dependent thinking levels. `get_commands` lists native prompt templates and skills with source metadata; extension commands are not yet supported. Full built-in model catalogs, scoped cycling, and other RPC commands are incomplete. |
| TUI, MCP, codemode | Release `pi mcp list [--json]` discovers tools from basic stdio and Streamable HTTP configurations, including configured HTTP headers. Release agent turns declare and call `direct` MCP tools using the stdio process or HTTP session established during discovery. Streamable HTTP handles both JSON replies and SSE replies without waiting for the server to close the stream. `pi mcp login <server>` supports native browser OAuth with a loopback callback, S256 PKCE, and dynamic client registration; it saves credentials in `mcp-auth.json`. Stored credentials can be refreshed using discovery metadata, and `pi mcp logout <server>` removes them. An open session reconnects a server that needed sign-in on its next prompt after an external login. In-session `/mcp login <server>` accepts a browser loopback callback and cancels an outstanding sign-in on terminal shutdown. An experimental RPC command and the opt-in `--tools codemode` agent tool execute JavaScript in QuickJS with branch-local `load()` and `store()`, formatted text, console and image output, and optional `timeout_ms` and `max_output_tokens` source directives. Truncated text and displayed images are saved to private files. Agent scripts can call active tools through `tools`; nested calls are synchronous and do not run extension tool hooks. Native MCP refreshes tool catalogs from stdio list-change notifications and Streamable HTTP GET streams from servers that advertise list-change support. Dropped GET notification streams reconnect with backoff and resume with the last event ID when available. |

Native prompt templates and skill commands can be invoked in print and RPC modes. Discovery respects project trust and explicit resource flags.

The initial interactive terminal mode accepts prompts, supports backspace and bracketed paste, and displays provider replies. It restores terminal modes on orderly exit and SIGTERM. It does not yet implement Pi's differential TUI renderer, full editor or screen parity.

Release RPC also supports importing version 3 JSONL sessions without overwriting existing files. Session switches and imports can explicitly override a missing working directory.

Release RPC supports manual compaction with a native provider request and JSONL persistence. The differential covers simple text history, custom summary instructions, and the already-compacted error; split-turn and repeated-summary parity are incomplete.

The simulation model registry reloads local `models.json` catalogs on refresh and preserves extension overrides. This does not implement provider-driven refresh, concurrent availability refresh, or the interactive model selector.

Native stored API-key resolution supports `!command` values and reports a failed command as stored but not configured. Release RPC can serve state and command discovery while a Bash command runs. A `user_bash` extension can supply an `operations.exec` callback; native RPC decodes its byte chunks, streams output, and records the result.

Release RPC passes inline image attachments through prompts, steering, and follow-up queues. OpenAI Chat Completions image delivery is covered by the differential; image conversion and resizing are not implemented.

Release agent-backed print and RPC modes embed QuickJS-ng for extension files that export a default factory. They discover loose files and package entry points in the agent and trusted project extension directories; `--no-extensions` still allows explicit `--extension` paths. esbuild strips types and bundles dependencies that do not need Node.js APIs. Supported extension APIs include `on("session_start", handler)`, `on("session_shutdown", handler)`, `appendEntry`, and `registerTool` with synchronous or asynchronous callbacks. Native tool selection applies the CLI allowlist and distinguishes `--no-builtin-tools` from `--no-tools`. The `@earendil-works/pi-ai/models` virtual module (also under `@mariozechner`) exposes native `clampThinkingLevel`. Configured package sources, Node.js and other Pi virtual modules, the rest of the extension API, and TUI extension loading are not implemented.

RPC `export_html` writes a static transcript and uses a fallback palette when the configured theme is missing. It supports hex colors from explicitly supplied themes and from themes discovered by name in the agent and trusted project directories. It does not reproduce Pi's interactive HTML viewer or implement TUI theme selection.

RPC extensions can cancel new or resumed sessions and forks through `session_before_switch` and `session_before_fork`.

## Build

Use Bash, a C compiler and archiver, and a Rattle checkout at revision `3237c1496bb7566637d2bacf51c67d8c984d4e56`. The default checkout location is `../rattle`, relative to this repository:

```sh
git clone https://github.com/anthropics/rattle ../rattle
git -C ../rattle switch --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
(cd ../rattle/antt && rustup target add x86_64-unknown-linux-musl)
(cd ../rattle/rattle && ./bootstrap.sh)
git clone --branch v0.12.1 --depth 1 https://github.com/quickjs-ng/quickjs ../quickjs-ng
./build.sh
./tests/cli-parity.sh
```

The build script targets `build/pi` and requests Rattle `-O3 --whole-program --no-fallback`. The executable is an unproved build; it carries no Rattle verification claim. Set `RATTLE_ROOT` to the directory containing Rattle's `library/` and `build/` if the checkout is elsewhere, or `RATTLE_COMPILER` to override the compiler path.

The pinned compiler completed bootstrap with byte-identical Stage 4 and 5 binaries. Both release and simulation link libcurl. Run `node tests/release-print-parity.mjs` to compare the release binary against pinned Pi over a loopback model server.

The CLI test needs a built [pinned Pi checkout](docs/parity-adapter.md), by default in `../pi`. While the full compiler is bootstrapping, `./tests/rust-preflight.sh` checks source behavior with Rust's standard library; it does not verify native Rattle compilation. Set `RATTLE_BOOTSTRAP_LIB_DIR` to Rattle's `build/stage2` after its standard library artifacts are available to build the CLI with the Stage 1 compiler, without optimization.

Set `QUICKJS_ROOT` if the pinned QuickJS-ng source checkout is not at `../quickjs-ng`. Release builds need the native Linux x86-64 esbuild 0.28.2 executable on PATH or in `PI_BUILD_ESBUILD`. Use the native executable, not the npm JavaScript launcher. The release embeds it and starts it only when loading a TypeScript extension; no Node.js, `node_modules`, or separate esbuild executable is needed at runtime.

After building the release, run `./build.sh --simulation && ./tests/simulation-parity.sh` to measure the upstream suite against the native binaries. The runner exits 1 for simulation failures or uncredited passes. It writes the full report to `build/simulation-results.json` and the uncredited case inventory to `build/simulation-uncredited.json`.

The release and simulation builds need libcurl development headers and libraries (on Ubuntu, `libcurl4-openssl-dev`), libyaml development headers and libraries (`libyaml-dev`), and OpenSSL's libcrypto (`libssl-dev`) for MCP tool-name hashing. `CURL_CFLAGS`, `CURL_LIBS`, `YAML_CFLAGS`, and `YAML_LIBS` override the compiler and linker flags. Both builds embed Linux x86-64 `fd` and `rg` binaries that support `--no-require-git`; set `PI_BUILD_FD` and `PI_BUILD_RG` if compatible binaries are not on the build PATH. At runtime, the agent checks its configured `bin` directory first, then compatible tools on PATH (`fd` or `fdfind`, and `rg`), then uses the embedded copies without downloading anything.

With the simulation binary, `node tests/faux-parity.mjs` checks the faux registry and queue, `node tests/sse-parity.mjs` compares the decoder to pinned Pi, `node tests/http-parity.mjs` runs loopback HTTP/SSE fixtures, and `node tests/provider-parity.mjs [api]` compares model requests and replies. `node tests/tools-parity.mjs` exercises the built-ins, including bundled search with an empty PATH and the managed-directory override; `node tests/builtin-tools-parity.mjs` runs them beside Pi's own tools on the same files, with random edits. Tool call arguments are converted and checked against each tool's JSON Schema as Pi does: `node tests/schema-parity.mjs` repeats every call of Pi's own schema tests, the JSON-Schema-Test-Suite among them, and random schemas natively, and `node tests/arguments-parity.mjs` compares what a model reads back after loose, wrong, and malformed calls. The format patterns and conversion rules come from TypeBox (MIT, see `src/typebox-license.txt`).

`./tests/ffi-build.sh && ./tests/ffi-smoke.sh` requests an independent optimized C archive linkage smoke test with the full compiler. With `RATTLE_BOOTSTRAP_LIB_DIR` and an explicit Stage 1 `RATTLE_COMPILER`, the smoke test exercises C linkage without Rattle optimization.
