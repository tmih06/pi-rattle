# Coding-agent simulation parity

## Native evidence audit

The former 318/569 figure counted green Vitest cases with any completed native
operation. It did not show that the behavior being asserted ran natively.
`tests/simulation-native-evidence.mjs` now lists reviewed cases and the native
wire operation each must exercise. The runner preserves the raw report and
writes the full names of all uncredited green cases to
`build/simulation-uncredited.json`. Lack of evidence is not an upstream skip.

Some cases call Pi's TypeScript classes directly, so nothing of them can run natively as written. For 54 of them
`tests/simulation-native-cases.ts` has bodies that check the same behavior in the native program, through extensions,
RPC, or its terminal screen; `tests/simulation-native-cases.mjs` puts them in the disposable checkout. Several MCP sign-in,
shutdown, and fork cases have replacements in `tests/simulation-*.ts` files of their own. These count as credited, but
they are not Pi's own assertions.

Known sources of false credit in the legacy run:

| Cases to withhold | Where the behavior actually runs |
|---|---|
| All 17 green `agent-session-codemode` cases; the 53 green `agent-session-mcp`, 9 green `agent-session-mcp-oauth`, and 1 green `10285-mcp-tool-renderers` cases | Pinned Pi's codemode, tool-search and MCP extensions/runtime run in Node, with harness-managed registration and loadout. Nested dispatch uses Pi's `NestedToolCallRunner` and `runToolCall`; native persistence of the result is not native orchestration. |
| Skill and prompt-template expansion in `agent-session-prompt` | These three cases exercise native selection, file reading, frontmatter stripping and template substitution from test-supplied resource lists. |
| Skill discovery and collisions in regression #2781 | These cases exercise native discovery of project and user skills and local package manifests, YAML skill metadata, and collision precedence. Package installation, ignore patterns, and discovery of other resource types are not covered. |
| RPC, print/TUI wiring, and CLI parsing tests using upstream mode/parser imports (including #5868, #9068, #5943, #7150) | Pinned Pi receives/parses the command or drives mode lifecycle. A downstream session method or snapshot cannot certify that behavior. #7269 exercises the native CLI parser; #7290, #7911, and #7925 exercise native JSON event projection, not the full print mode. |
| Settings and model extension cases asserting JS policy (including thinking-level cycling, extension input processing and bind/reload in `agent-session-model-extension`) | The harness maintains settings/model mirrors, chooses a thinking level, validates overrides, dispatches hooks and performs lifecycle transitions. Native settings reads/writes alone do not certify those assertions. |
| Session name events/newline filtering, tree preflight/selection and reload guards (#3686, #5996, #3688, #12576, #9154, #9178, #9221) | Harness code sanitizes names, emits notifications, selects branches, prepares history or applies concurrency guards. The journal and the later summary generation can still be native. |
| Custom bash operation and output processing cases in `agent-session-bash-persistence` | The harness can call the Pi Bash executor, tracks active operations, and strips ANSI from native chunks in JS. Native result persistence and deferral are covered separately. |
| Queue, context, boundary and tool-loadout cases not yet certified | The harness synthesizes input/context events, rebuilds system-prompt sections and filters active/callable tools. Native persistence/streaming can coexist with JS behavior under assertion. |

This is a conservative lower bound: uncredited cases include both known
TypeScript implementations and other cases not yet verified assertion by
assertion. Giving credit to a new case requires checking the source of its
asserted behavior, not just adding a native call to the test.

Scope: Pi's AI, agent, coding-agent, TUI, MCP, codemode, and schema packages on Linux x86-64. Chord, Durable, P2, P4, and desktop apps are out of scope.

`./build.sh --simulation` builds a test-only binary with version negotiation, initialization, and shutdown over JSONL. `./tests/simulation-parity.sh` runs all 119 pinned files in a disposable checkout and writes individual results to `build/simulation-results.json`. Each active case probes the native binary. Files without a replaceable harness fail explicitly rather than running against Pi and inflating the native count. The replacement harness supports literal and callback-generated faux responses, image attachments, live lifecycle events and deltas, queued prompts, cancellation, and custom tool callbacks. The fixture driver acknowledges live events so subscribers can send control requests before the native loop continues; the driver also supplies the retry delay at these checkpoints. Stream options, deferred responses, and custom extension, resource and session fixtures are not implemented yet. The rest of this document describes the target adapter contract.

Native simulation fixtures can also open a version 3 JSONL journal, resume its last recorded branch, select a branch point, and insert a supplied compaction summary. The harness exposes read-only journal snapshots after prompt completion. `node tests/session-parity.mjs` checks native resume and reads the resulting journal with pinned Pi.

## Baseline and case inventory

Pin Pi to `0d3807b86c1c1a1f2fd97c91e79192ce8fe3a327`. Run its `./test.sh` wrapper with this Vitest command to retain the isolated home and lack of real credentials (use `fd` 10.5.1 on PATH):

```sh
./test.sh node node_modules/vitest/dist/cli.js --run \
    --project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated \
    packages/coding-agent/test/suite
```

The baseline is 119 files, 568 passed, one upstream skip. Track all 569 cases by upstream file and full test name, with each mapped to its original assertions on the adapter, a named equivalent Rattle test, or the documented upstream skip. Track unsupported cases as failures until implemented, not as new skips. An upstream revision change requires an inventory and expectation review.

## Two paths through the same native harness

1. **Public behavior:** run the release `pi --mode rpc` and print entry points under an isolated home with local scripted HTTP/SSE providers. Run the same fixtures against pinned Pi. Compare command IDs, replies, error messages, tool results, ordered session events, JSONL files, and exit codes; use a PTY for interactive fixtures. Exclude only documented nondeterminism such as timestamps, generated IDs, and temporary paths while preserving their consistency within a run. A successful RPC `prompt` reply is admission, not completion; observe the corresponding `agent_settled` event.
2. **In-process simulation behavior:** build a separate, test-only `pi` with a private versioned JSONL protocol over stdio. It runs the same native session, agent loop, tools, and event machinery, with dependencies injected for faux providers, clocks, and callback fixtures. There is one child process and isolated working directory per harness, with no real provider endpoints or credentials. Stdout is reserved for protocol records and stderr for diagnostics. Do not compile the private protocol into the release executable.

## TypeScript harness adapter

Run upstream test files unchanged where possible from a disposable copy of the pinned tree, replacing imports of `packages/coding-agent/test/suite/harness.ts` with an adapter that retains its API for supported cases. Use original model and response fixture builders; do not run TypeScript session or agent implementations in the candidate path. Keep Node as a driver for Vitest fixtures and callbacks only.

- `createHarness(options)` starts the native test binary, negotiates protocol version, initializes models, settings, tools, resources and session fixtures, and subscribes before exposing the session proxy. Use tagged request, response, event and callback records with correlation IDs; preserve per-session event order. Expose unsupported operations as explicit errors.
- Queue `setResponses` and `appendResponses` in call order and acknowledge them before starting a session operation. The native faux provider owns FIFO consumption, emitted chunks, call counts, deferred state and cancellation. Responses can be literal assistant messages or callback IDs. When a response factory is selected, the child requests it with the transcript, stream options, provider state and request model; the driver invokes the original fixture and returns its value or error. Callback replies must be serviced while a command is pending to avoid deadlocks. Use this bridge for serializable tool and fixture callbacks too.
- Mirror synchronous observations (`events`, `eventsOfType`, `getModel`, `getPendingResponseCount`, and readable session state) from ordered snapshots or deltas published by the native process before the related operation resolves. Flush queued mutations before prompts; do not infer results or event order from test inputs. Match the session API's completion boundaries, including prompt promises and queue admission, so the adapter does not hide timing regressions.
- Cleanup drains protocol work and shuts down the child, enforcing a timeout, checking stderr and exit status, and removing the fixture directory. EOF or malformed responses fail the case, including when no requests remain.

The harness is not a drop-in shim for every test: some cases spy on methods, inspect object identity or module state, use closures that capture live objects, or import concrete TypeScript classes. Preserve those assertions with narrowly mapped native tests where a wire proxy cannot express them. For extension-loading or code-mode cases, run the actual native compatibility path; a Node callback fixture is not evidence that the production path works.

The runner redirects the imports of `createFindToolDefinition` in regressions 3302, 3303, and 12066 to `simulation-find.ts`. It preserves the original assertions and their filesystem fixtures, and requires a completed native `tool.run` for each passing case.

Plain extension tools declared by test fixtures use the native loadout and tool dispatch. TypeScript supplies the tool declarations and executes the fixture callbacks; the native runner applies loadout changes before the next provider turn. Nested tool orchestration and extension-registered MCP servers are checked through the release instead, with bodies in `simulation-native-cases.ts`. Codemode scripts and their nested calls run natively.

The shutdown regressions 5080 and 5724 mock Node's streams, so the runner replaces their bodies. The replacements drive the release binary in a PTY through `simulation-interactive-shutdown.py`, which closes the terminal or makes single terminal calls fail (`simulation-lost-tty.c`), and assert the same outcomes: exit code, one cleanup, one crash record and the 5 second bound. The two cases about Node's uncaught exceptions and listener counts have no native counterpart and still fail.

Start with one prompt/stream/settlement case, then FIFO response factories and tool callbacks, then queues, retries and abort, followed by sessions, compaction, extensions, MCP, and codemode. Each batch adds its case mappings and runs both the original baseline and the candidate checks. Parity claims require all mapped assertions to pass, not just agreement on final text.
