# pi-rattle

This repository contains a Linux x86-64 Rattle port in progress of the Pi coding-agent harness.

| Area | Current state |
| --- | --- |
| CLI | Arguments, help, version, print, JSON and RPC modes, and the interactive mode, with Pi's error messages. |
| Data and settings | JSON/JSONL codec, scoped settings reads and writes with Pi-compatible lock directories, selected legacy migrations, and persisted project trust with ancestor lookup. Native context-file discovery loads global and ancestor instructions into release prompts and honors `--no-context-files`. CLI approval flags remain session-only; interactive trust prompts are not implemented. |
| Parity | 19 native CLI differential cases against pinned Pi. [Native simulations](docs/parity-adapter.md): 485/569 credited, 41 uncredited Vitest passes, 42 failed, 1 upstream skip (119 files). The credited cases run Pi's test bodies against an adapter, except for 33 whose bodies are replaced by equivalents for the native program. |
| Providers | OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini, with the same requests as Pi: reasoning, prompt caching, tool schemas and grammars, images, session routing, and each server's differences. Usage and cost, retries, and error messages match too. `tests/provider-parity.mjs` compares both sides over all 1,373 catalog models that use these APIs. Not ported: Bedrock, Vertex, Azure, Mistral, Codex, Copilot, and Pi's other APIs, Anthropic message threads and subscription sign-in. The faux model registry serves the simulation suite. |
| Agent | Live faux text, thinking, and tool-call deltas, steer/follow-up queueing, abortable faux streams and retries, and tool dispatch with results and subsequent agent turns. |
| Built-in tools | `read`, `write`, `edit`, `ls`, `grep`, `find` and `bash` with the output of Pi's own, which `tests/builtin-tools-parity.mjs` compares. Images are not resized or converted, and names sort only approximately as ICU does. |
| Sessions | Version 3 JSONL files that are first written when there is a reply, default and configured directories, `--continue`, `--resume`, exact and partial IDs, paths, and `--fork`, across projects too. A resumed session has the tools again that it had loaded. Trees, forks, summaries of branches, and manual and automatic compaction. |
| RPC | Prompts, queues, models, thinking levels, session changes, statistics, `!` commands, compaction, extension commands and dialogs. Work that is going on can be queried, steered and aborted. |
| TUI, MCP, codemode | MCP servers over stdio and Streamable HTTP connect in the background, and prompts say which ones are still connecting. Tools are declared, called from codemode, or found with `tool_search`, as each server's `exposure` and the `codemode` setting say; the system prompt and the declarations read as in Pi. Servers can withdraw and add tools, dropped notification streams resume, and `pi mcp list`, `login` and `logout` work, with browser sign-in, dynamic registration and token refresh. Codemode runs scripts in QuickJS with `load()`, `store()`, images, and limits. `node tests/codemode-parity.mjs` asks both programs thousands of random questions about random tools through `api()`, `searchTools()` and the other lookups. Not there yet: `models` in scripts, loading tools of extensions with `tool_search`, and MCP servers that extensions register. |

Native prompt templates and skill commands can be invoked in print and RPC modes. Discovery respects project trust and explicit resource flags.

Interactive mode shows replies, thinking, tool calls and command output while they arrive. Enter queues a prompt for the running agent, Alt+Enter one for after the run, Alt+Up takes queued prompts back, and Escape ends the run, a retry, a compaction or a `!` command. The start screen lists the context files, skills, prompts and extensions that were loaded, and what could not be. Shift+Tab, Ctrl+P and Ctrl+T change the thinking level, the model and the display of thinking. The prompt suggests commands, models, thinking levels, providers, `@files` and, on Tab, paths. `python3 tests/interactive-live.py` puts Pi and the port through the same runs and compares their screens while they go on; `PI_PTY_DIFFERENTIAL=1 python3 tests/interactive-pty.py` does so for finished screens (`PI_PTY_PART=1/4` runs a quarter of them). `/login` stores API keys, and without any model the prompt starts and asks for one. `/settings` changes every setting that Pi's menu has. Those for the theme, cache warming, the transport, Mermaid diagrams, notices, the hardware cursor, clearing on shrink, image resizing and the mouse in fullscreen mode are saved but have no effect here yet. `/tree`, or Escape twice, goes back to any entry of the session, with a summary of the branch that is left if wanted. Ctrl+G edits the prompt in the user's own editor and Ctrl+Z suspends. Not there yet: signing in with an account and the keys of Amazon Bedrock and Google Vertex AI in `/login`, `/share`, `/bug` and pasting images. Extensions can cancel a move in the tree but not write its summary. Prompts typed during a `!` command wait for its end, where Pi sends them at once.

Pi's built-in models are in `src/model_catalog.jsonl`, which `node tests/model-catalog.mjs --write` updates. `models.json` changes and extends them as in Pi. `--provider`, `--model`, `--models` and the `enabledModels` setting find models with Pi's rules, `--list-models` prints the same table, and `/scoped-models` chooses which ones Ctrl+P goes through. `node tests/models-parity.mjs` compares every model and thousands of random names and patterns. Models whose API is not ported are known, so that a name means the same as in Pi, but they are not listed and cannot be used. The lists are not refreshed over the network, and `@(a|b)` patterns are read as plain text.

Markdown is read and laid out as in Pi, formulas and mixed Chinese, Japanese and Korean text included. The rules come from marked and marked-cjk-friendly (MIT, see `src/marked-license.txt`), and QuickJS's regular expressions run them. Code in Markdown and in the read and write tools is colored by Pi's version of highlight.js (BSD, `src/highlight.min.js`), which runs in QuickJS. `node tests/markdown-parity.mjs` renders everything that Pi's own Markdown and formula tests do, random texts and code in 21 languages in both programs. When Pi changes its versions, `node tests/markdown-rules.mjs --write`, `node tests/latex-symbols.mjs --write` and `node tests/highlight-bundle.mjs --write` update the stored rules. Mermaid diagrams stay as source.

Release RPC also supports importing version 3 JSONL sessions without overwriting existing files. Session switches and imports can explicitly override a missing working directory.

Release RPC supports manual compaction with a native provider request and JSONL persistence. The differential covers simple text history, custom summary instructions, and the already-compacted error; split-turn and repeated-summary parity are incomplete.

The simulation model registry reloads local `models.json` catalogs on refresh and preserves extension overrides. This does not implement provider-driven refresh, concurrent availability refresh, or the interactive model selector.

Native stored API-key resolution supports `!command` values and reports a failed command as stored but not configured. Release RPC can serve state and command discovery while a Bash command runs. A `user_bash` extension can supply an `operations.exec` callback; native RPC decodes its byte chunks, streams output, and records the result.

Release RPC passes inline image attachments through prompts, steering, and follow-up queues. OpenAI Chat Completions image delivery is covered by the differential; image conversion and resizing are not implemented.

Extensions run in QuickJS-ng in every mode. They are found as in Pi: loose files, directories with an entry point, configured packages, and `--extension`. The embedded esbuild strips types and bundles what they import from their own files. The port brings its own versions of the Node.js modules that extensions commonly use and of what Pi's packages export; a name that is missing says so when it is used. Handlers, tools, commands, flags, dialogs, provider requests, session changes and compaction behave as in Pi. `node tests/extension-parity.mjs [name]` runs the same extensions in both, Pi's own examples among them, and compares events, session entries, provider requests and files.

In the terminal interface, extensions have widgets, headers, footers, status texts, their own screens and dialogs, renderers for tools, messages and session entries, shortcuts, timers and the working indicator. Overlays take the place of the prompt instead of floating above the transcript, and components get no mouse events. As in Pi, `--no-extensions` and `builtin:` entries in the `extensions` setting also turn off codemode, tool search and MCP.

Providers with their own stream function or sign-in, virtual models, MCP servers from extensions, theme changes, replacing the prompt's editor, adding suggestions to it, and raw terminal input are refused or ignored. The output of commands that an extension runs, also through its own version of the `bash` tool, appears when they end. `fetch` supports GET and POST. Pi's bundled llama.cpp extension is not included.

RPC `export_html` writes a static transcript and uses a fallback palette when the configured theme is missing. It supports hex colors from explicitly supplied themes and from themes discovered by name in the agent and trusted project directories. It does not reproduce Pi's interactive HTML viewer or implement TUI theme selection.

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

The CLI test needs a built [pinned Pi checkout](docs/parity-adapter.md), by default in `../pi`. While the full compiler is bootstrapping, `./tests/rust-preflight.sh` builds the same sources with rustc in about a minute, as `build/preflight/pi` and `build/preflight/pi-simulation`; set `PI_CANDIDATE` or `PI_SIMULATION_BINARY` to run a comparison with them. This does not verify native Rattle compilation. Set `RATTLE_BOOTSTRAP_LIB_DIR` to Rattle's `build/stage2` after its standard library artifacts are available to build the CLI with the Stage 1 compiler, without optimization.

Set `QUICKJS_ROOT` if the pinned QuickJS-ng source checkout is not at `../quickjs-ng`. Release builds need the native Linux x86-64 esbuild 0.28.2 executable on PATH or in `PI_BUILD_ESBUILD`. Use the native executable, not the npm JavaScript launcher. The release embeds it and starts it only when loading a TypeScript extension; no Node.js, `node_modules`, or separate esbuild executable is needed at runtime.

After building the release, run `./build.sh --simulation && ./tests/simulation-parity.sh` to measure the upstream suite against the native binaries. The runner exits 1 for simulation failures or uncredited passes. It writes the full report to `build/simulation-results.json` and the uncredited case inventory to `build/simulation-uncredited.json`.

The release and simulation builds need libcurl development headers and libraries (on Ubuntu, `libcurl4-openssl-dev`), libyaml development headers and libraries (`libyaml-dev`), and OpenSSL's libcrypto (`libssl-dev`) for MCP tool-name hashing. `CURL_CFLAGS`, `CURL_LIBS`, `YAML_CFLAGS`, and `YAML_LIBS` override the compiler and linker flags. Both builds embed Linux x86-64 `fd` and `rg` binaries that support `--no-require-git`; set `PI_BUILD_FD` and `PI_BUILD_RG` if compatible binaries are not on the build PATH. At runtime, the agent checks its configured `bin` directory first, then compatible tools on PATH (`fd` or `fdfind`, and `rg`), then uses the embedded copies without downloading anything.

With the simulation binary, `node tests/faux-parity.mjs` checks the faux registry and queue, `node tests/sse-parity.mjs` compares the decoder to pinned Pi, `node tests/http-parity.mjs` runs loopback HTTP/SSE fixtures, and `node tests/provider-parity.mjs [api]` compares model requests and replies. `node tests/tools-parity.mjs` exercises the built-ins, including bundled search with an empty PATH and the managed-directory override; `node tests/builtin-tools-parity.mjs` runs them beside Pi's own tools on the same files, with random edits. Tool call arguments are converted and checked against each tool's JSON Schema as Pi does: `node tests/schema-parity.mjs` repeats every call of Pi's own schema tests, the JSON-Schema-Test-Suite among them, and random schemas natively, and `node tests/arguments-parity.mjs` compares what a model reads back after loose, wrong, and malformed calls. The format patterns and conversion rules come from TypeBox (MIT, see `src/typebox-license.txt`).

`./tests/ffi-build.sh && ./tests/ffi-smoke.sh` requests an independent optimized C archive linkage smoke test with the full compiler. With `RATTLE_BOOTSTRAP_LIB_DIR` and an explicit Stage 1 `RATTLE_COMPILER`, the smoke test exercises C linkage without Rattle optimization.
