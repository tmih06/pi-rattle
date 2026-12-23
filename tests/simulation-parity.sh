#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
root=$PWD
pi=$(realpath "${PI_ROOT:-../pi}")
binary=$(realpath "${PI_SIMULATION_BINARY:-build/pi-simulation}")
release=$(realpath "${PI_RATTLE_RELEASE:-build/pi}")
revision=0d3807b86c1c1a1f2fd97c91e79192ce8fe3a327
if [[ $(git -C "$pi" rev-parse HEAD) != "$revision" || ! -x $binary || ! -x $release ||
    ! -f $pi/node_modules/vitest/dist/cli.js ]]; then
    printf 'Need the pinned, built Pi checkout and both native binaries.\n' >&2
    exit 2
fi

mkdir -p build
copy=$(mktemp -d "$root/build/pi-suite.XXXXXXXX")
trap 'rm -rf -- "$copy"' EXIT
git -C "$pi" archive "$revision" | tar -x -C "$copy"
for name in node_modules packages/ai/src/providers/data; do
    if [[ -d "$pi/$name" ]]; then
        ln -s "$pi/$name" "$copy/$name"
    fi
done
for package in "$pi"/packages/*; do
    name="packages/${package##*/}"
    for dir in dist node_modules; do
        if [[ -d "$package/$dir" && -d "$copy/$name" ]]; then
            ln -s "$package/$dir" "$copy/$name/$dir"
        fi
    done
done
suite="$copy/packages/coding-agent/test/suite"
mv "$suite/harness.ts" "$suite/harness-fixtures.ts"
cp "$root/tests/simulation-harness.ts" "$suite/harness.ts"
cp "$root/tests/"{simulation-setup.ts,simulation-client.mjs,simulation-find.ts,simulation-native-evidence.mjs,simulation-session-discovery.ts,simulation-cli.ts,simulation-settings.ts,simulation-bash.ts,simulation-session-fork.ts,simulation-inline-extensions.ts,simulation-resources.ts} "$suite"
cp "$root/tests/simulation-json-event.ts" "$suite"
cp "$root/tests/simulation-rpc-extension.ts" "$suite"
cp "$root/tests/simulation-mcp-http.ts" "$suite"
oauth_suite="$suite/agent-session-mcp-oauth.test.ts"
sed -i -e '1i import { testNativeMcpShutdown, testNativeMcpLoginTimeout, testNativeMcpRegisterClient, testNativeMcpCallbackPort, testNativeMcpLoginNextTurn, testNativeMcpSignIn, testNativeMcpPastedRedirect, testNativeMcpSignInShutdown, testNativeMcpConfiguredCallback } from "./simulation-mcp-oauth.ts";' \
    -e '/it("gives up on pi mcp login after --timeout, also while the authorization server hangs"/,/^\s\{1\}});/c\	it("gives up on pi mcp login after --timeout, also while the authorization server hangs", testNativeMcpLoginTimeout);' \
    -e '/it("registers with the configured client name"/,/^\s\{1\}});/c\	it("registers with the configured client name", testNativeMcpRegisterClient);' \
    -e '/it("adds the listening port to a callback URL without one"/,/^\s\{1\}});/c\	it("adds the listening port to a callback URL without one", testNativeMcpCallbackPort);' \
    -e '/it("uses credentials from pi mcp login on the next turn"/,/^\s\{1\}});/c\	it("uses credentials from pi mcp login on the next turn", testNativeMcpLoginNextTurn);' \
    -e '/it("signs in through the browser, refreshes expired tokens, and signs out"/,/^\s\{1\}});/c\	it("signs in through the browser, refreshes expired tokens, and signs out", testNativeMcpSignIn);' \
    -e '/it("accepts a pasted redirect URL when the browser cannot reach the callback"/,/^\s\{1\}});/c\	it("accepts a pasted redirect URL when the browser cannot reach the callback", testNativeMcpPastedRedirect);' \
    -e '/it(`cancels a sign-in waiting on ${path} when the session shuts down`/,/^\s\{2\}});/c\		it(`cancels a sign-in waiting on ${path} when the session shuts down`, () => testNativeMcpSignInShutdown(path));' \
    -e '/it("uses the configured callback URL and scope"/,/^\s\{1\}});/c\	it("uses the configured callback URL and scope", testNativeMcpConfiguredCallback);' \
    -e '/it("closes the session without refreshing an expiring token"/,/^\s\{1\}});/c\	it("closes the session without refreshing an expiring token", testNativeMcpShutdown);' "$oauth_suite"
cp "$root/tests/simulation-mcp-oauth.ts" "$suite"
mcp_suite="$suite/agent-session-mcp.test.ts"
sed -i \
    -e '1i import { serveMcpFixture, serveMcpStdioFixture } from "./simulation-mcp-http.ts";' \
    -e '/^[[:space:]]*it("removes MCP tools with --no-tools"/,/^[[:space:]]*});/s/await setup("direct", undefined, {/await setupNativeDirect({/' \
    -e '/^[[:space:]]*it("declares directly exposed MCP tools to the model"/,/^[[:space:]]*});/s/await setup("direct")/await setupNativeDirect()/' \
    -e '/^[[:space:]]*it("reaches a direct MCP tool whose parameter names providers reject from codemode, and says so"/,+10s/await setup("direct", () => tools, { builtInTools: \["tool_search"\] })/await setupNativeDirect({ listTools: () => tools, builtInTools: ["tool_search"] })/' \
    -e '/^[[:space:]]*it("does not declare unnamed MCP tools restored from the transcript"/,+10{ s/await setup("direct")/await setupNativeDirect()/; s/await setup("direct", undefined, {/await setupNativeDirect({/; }' \
    -e '/^[[:space:]]*it("rejects direct model calls to codemode-only MCP tools,/,+1s/await setup("codemode")/await setupNativeDirect({}, "codemode")/' \
    -e '/^[[:space:]]*it("keeps codemode-only MCP tools callable across tree navigation"/,/^[[:space:]]*});/s/await setup("codemode")/await setupNativeDirect({}, "codemode")/' \
    -e '/^[[:space:]]*it("exposes codemode-only MCP tools through codemode and hides them from the model"/,+1s/await setup("codemode")/await setupNativeDirect({}, "codemode")/' \
    -e '/^[[:space:]]*it("applies per-tool exposure overrides"/,/^[[:space:]]*});/s/await setup("hidden", undefined, {/await setupNativeDirect({}, "hidden", {/' \
    -e '/^[[:space:]]*it("finds tools from scripts with searchTools() and describeTool()"/,+1s/await setup("codemode")/await setupNativeDirect({}, "codemode")/' \
    -e '/"withdraws and restores %s MCP tools the server changes"/,+24{ s/await setup(exposure, () => tools)/await setupNativeDirect({ listTools: () => tools, stdio: exposure === "direct", listChanges: true }, exposure)/; s/await new Promise((resolve) => setTimeout(resolve, 10));/await vi.waitFor(async () => {\n\t\t\t\t\tawait (harness.session as unknown as { refreshMcpTools(): Promise<void> }).refreshMcpTools();\n\t\t\t\t\texpect(reachable().includes("mcp__docs__fail")).toBe(tools.some(({ name }) => name === "fail"));\n\t\t\t\t});/; }' \
    -e '/^[[:space:]]*it("lists and reads resources with Codex.s resource tools"/,+1s/await setup("direct", undefined, {/await setupNativeDirect({/' \
    -e '/^[[:space:]]*it("makes the resource tools callable from codemode for codemode servers"/,+1s/await setup("codemode", undefined, { resources: true })/await setupNativeDirect({ resources: true }, "codemode")/' \
    -e '/^[[:space:]]*it("lists servers by the first line of their instructions/,+1s/await setup("deferred", undefined, \(.*\));/await setupNativeDirect(\1, "deferred");/' \
    -e '/^[[:space:]]*it("lets tool_search declare unnamed MCP tools/,+1s/await setup("deferred", undefined, \(.*\));/await setupNativeDirect(\1, "deferred");/' \
    -e '/^[[:space:]]*it("activates tool_search for deferred MCP tools/,+2s/await setup("deferred")/await setupNativeDirect({}, "deferred")/' \
    -e '/^[[:space:]]*it("finds nothing to load when every matching tool/,+1s/await setup("direct", undefined, \(.*\));/await setupNativeDirect(\1);/' \
    -e '/^[[:space:]]*it("treats codemode MCP tools as reachable through an active tool_search"/,+4{ s/await setup("codemode", undefined, {/await setupNativeDirect({/; s/^\([[:space:]]*\)});$/\1}, "codemode");/; }' \
    -e '/^[[:space:]]*it("describes the server with its configured description and returns its instructions to scripts"/,+5{ s/await setup("codemode", undefined, {/await setupNativeDirect({/; s/^\([[:space:]]*\)});$/\1}, "codemode");/; }' \
    -e '/^[[:space:]]*it("leaves servers with only direct tools out of the servers section"/,+1s/await setupSlow({ exposure: "direct" }, 0)/await setupNativeDirect()/' \
    -e '/^[[:space:]]*it("fails a script.s call to a server that failed to connect, with why"/,+1s/const { harness } = await setupSlow({ failWith: "spawn blender ENOENT" }, 0)/const harness = await createHarness({ initialActiveToolNames: [], nativeMcpServers: { slow: { command: "pi-rattle-missing-mcp-fixture" } } }); harnesses.push(harness)/' \
    -e '/^[[:space:]]*it("fails a script.s call to a server that failed to connect, with why"/,+15s/spawn blender ENOENT/spawn pi-rattle-missing-mcp-fixture ENOENT/' \
    -e '/^[[:space:]]*it("does not activate codemode when autoEnableCodemode is false"/,+1s/await setup("codemode", undefined, { autoEnableCodemode: false })/await setupNativeDirect({ autoEnableCodemode: false }, "codemode")/' \
    -e '/^[[:space:]]*it("keeps MCP tools when --tools names no MCP tool"/,/^[[:space:]]*it("removes MCP tools with --no-tools"/{ s/await setup(exposure, undefined, {/await setupNativeDirect({/; s/await setup("codemode", undefined, {/await setupNativeDirect({/; /resources: true/,+1s/});/}, exposure);/; /toolExposure: { fail: "direct" }/,+1s/});/}, "codemode");/; }' \
    -e '/^[[:space:]]*it("reaches deferred MCP tools through codemode when tool_search is not available"/,+4c\	it("reaches deferred MCP tools through codemode when tool_search is not available", async () => {\n\t\tconst { harness, notifications } = await setupNativeDirect({ allowedToolNames: ["codemode"], withoutToolSearch: true }, "deferred");' \
    -e '/^[[:space:]]*it("warns when deferred MCP tools have neither tool_search nor codemode"/,+1s/await setup("deferred", undefined, { withoutToolSearch: true })/await setupNativeDirect({ withoutToolSearch: true }, "deferred")/' \
    -e '/^[[:space:]]*it("tells scripts what directly exposed MCP tools resolve to"/,+4{ s/await setup("direct")/await setupNativeDirect()/; s/harness.session.setActiveToolsByName(/await harness.session.setActiveToolsByName(/; }' \
    -e '/^[[:space:]]*it("does not let codemode call itself or inactive direct tools"/,+5{ s/await setup("direct")/await setupNativeDirect()/; s/harness.session.setActiveToolsByName(/await harness.session.setActiveToolsByName(/; }' \
    -e '/await setup("codemode", () => \[\.\.\.tools, \.\.\.SERVER_TOOLS\])/s/await setup("codemode", () => \[\.\.\.tools, \.\.\.SERVER_TOOLS\])/await setupNativeDirect({ listTools: () => [...tools, ...SERVER_TOOLS] }, "codemode")/' \
    -e '/^[[:space:]]*it("filters MCP tools by the mcp__ entries of --tools"/,+1s/await setup("codemode", undefined, {/await setupNativeDirect({/' \
    -e '/^[[:space:]]*it("removes MCP tools matching --exclude-tools patterns"/,+1s/await setup("codemode", undefined, {/await setupNativeDirect({/' \
    "$mcp_suite"
sed -i '/^[[:space:]]*function declaredToolNames/i\    async function setupNativeDirect(options: { allowedToolNames?: string[]; excludedToolNames?: string[]; waitForTools?: boolean; resources?: boolean; toolExposure?: McpServerEntry["config"]["toolExposure"] } = {}, exposure: McpExposure = "direct", config: Partial<McpServerEntry["config"]> = {}) {\n        const calls: string[] = [];\n        const pair = createFakeServer(calls, { resources: options.resources });\n        const servers: typeof pair.server[] = [];\n        const url = await serveMcpFixture(pair, () => servers.push(pair.server));\n        const harness = await createHarness({ initialActiveToolNames: options.allowedToolNames?.filter((name) => name === "codemode") ?? [],\n            allowedToolNames: options.allowedToolNames, excludedToolNames: options.excludedToolNames,\n            nativeMcpServers: { docs: { toolExposure: options.toolExposure, ...config, url, exposure } } });\n        harnesses.push(harness);\n        return { harness, servers, calls };\n    }\n' "$mcp_suite"
sed -i '/^[[:space:]]*it("filters MCP tools by the mcp__ entries of --tools"/,/^[[:space:]]*});/s/^\([[:space:]]*\)});$/\1}, "codemode");/; /^[[:space:]]*it("removes MCP tools matching --exclude-tools patterns"/,/^[[:space:]]*});/s/^\([[:space:]]*\)});$/\1}, "codemode");/' "$mcp_suite"
sed -i '/^[[:space:]]*it("does not hold the first prompt for codemode servers that are still connecting"/,+3s/await setupSlow({}, Number.POSITIVE_INFINITY)/await setupNativeSlow(Number.POSITIVE_INFINITY)/;
    /^[[:space:]]*it("waits for servers before tool_search searches"/,+2s/await setupSlow({ exposure: "deferred" }, 30)/await setupNativeSlow(30, { exposure: "deferred" })/;
    /^[[:space:]]*it("answers a search across namespaces without waiting for a connecting server, and says so"/,+2s/await setupSlow({}, Number.POSITIVE_INFINITY)/await setupNativeSlow(Number.POSITIVE_INFINITY)/;
    /^[[:space:]]*it("does not wait for servers a codemode script does not name"/,+2s/await setupSlow({}, Number.POSITIVE_INFINITY)/await setupNativeSlow(Number.POSITIVE_INFINITY)/;
    /^[[:space:]]*it("keeps the codemode description unchanged when the server connects"/,+8{
        s/await setupSlow({}, 20)/await setupNativeSlow(20)/
        s/await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));/await vi.waitFor(async () => {\n\t\t\tawait (harness.session as unknown as { refreshMcpTools(): Promise<void> }).refreshMcpTools();\n\t\t\texpect(harness.session.getCallableToolNames()).toContain("mcp__slow__search");\n\t\t});/
    }
    /^[[:space:]]*it("lists a server as connecting before it connects and appends its summary with the next prompt"/,+9{
        s/const { harness } = await setupSlow({ instructions: "Slow docs.\\nMore." }, 30);/const ready = Promise.withResolvers<void>();\n\t\tconst { harness } = await setupNativeSlow(0, {}, undefined, { instructions: "Slow docs.\\nMore.", initializeReplyGate: ready.promise });/
        s/await harness.session.prompt("first");/await harness.session.prompt("first");\n\t\tready.resolve();/
        s/await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));/await vi.waitFor(async () => {\n\t\t\tawait (harness.session as unknown as { refreshMcpTools(): Promise<void> }).refreshMcpTools();\n\t\t\texpect(harness.session.getCallableToolNames()).toContain("mcp__slow__search");\n\t\t});/
    }
    /^[[:space:]]*it("holds the first prompt for servers with direct tools"/,+2s/await setupSlow({ exposure: "direct" }, 30)/await setupNativeSlow(30, { exposure: "direct" })/;
    /^[[:space:]]*it("holds the first prompt for servers with direct tools only up to startupWaitMs"/,+2s/await setupSlow({ exposure: "direct" }, Number.POSITIVE_INFINITY, 20)/await setupNativeSlow(Number.POSITIVE_INFINITY, { exposure: "direct" }, 20)/;
    /calls a connecting server.s tool from a codemode script once it is there/,+2s/await setupSlow({}, 30)/await setupNativeSlow(30)/;
    /^[[:space:]]*it("fails a script.s call to a tool the connecting server does not bring"/,+2s/await setupSlow({}, 30)/await setupNativeSlow(30)/;
    /^[[:space:]]*it("lists a server with direct tools as connecting while the first prompt waits for it"/,+5{
        s/await setupSlow(/await setupNativeSlow(100,/
        s/{ exposure: "direct", toolExposure: { shot: "codemode" }, instructions: "Slow docs." },/{ exposure: "direct", toolExposure: { shot: "codemode" } },/
        s/^[[:space:]]*30,$/            undefined, { instructions: "Slow docs." },/
    }
    /^[[:space:]]*it("leaves servers with only direct tools out of the servers section"/,+2s/await setupSlow({ exposure: "direct" }, 0)/await setupNativeSlow(0, { exposure: "direct" })/;
    /^[[:space:]]*it("keeps direct tools declared in mode only until a codemode section lists them"/,+2s/await setupSlow({ exposure: "direct", toolExposure: { shot: "codemode" } }, 30)/await setupNativeSlow(100, { exposure: "direct", toolExposure: { shot: "codemode" } })/;
    /^[[:space:]]*it("waits for a connecting server before a script looks up tools"/,+2s/await setupSlow({}, 30)/await setupNativeSlow(30)/;
    /^[[:space:]]*it("waits for servers whose script identifiers differ from their names"/,+2s/await setupSlow({ name: "slow-docs" }, 30)/await setupNativeSlow(30, {}, undefined, { name: "slow-docs" })/;
    /^[[:space:]]*async function setupSlow(/i\    async function setupNativeSlow(initializeDelayMs: number, config: Pick<McpServerEntry["config"], "exposure" | "toolExposure"> = {}, startupWaitMs?: number, fixture: { name?: string; instructions?: string; initializeReplyGate?: Promise<void> } = {}) {\n        const notifications: string[] = [];\n        const calls: string[] = [];\n        const pair = createFakeServer(calls, { initializeDelayMs, instructions: fixture.instructions });\n        const started = Promise.withResolvers<void>();\n        const url = await serveMcpFixture(pair, started.resolve, false, fixture.initializeReplyGate);\n        const harness = await createHarness({ initialActiveToolNames: [], nativeMcpBackground: true, nativeMcpStartupWaitMs: startupWaitMs, nativeMcpServers: { [fixture.name ?? "slow"]: { ...config, url } } });\n        harnesses.push(harness);\n        await started.promise;\n        await harness.session.bindExtensions({ uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }) });\n        return { harness, notifications, calls };\n    }\n
' "$mcp_suite"
sed -i '/function setupNativeDirect/,/const servers:/s/allowedToolNames?: string\[\]/listTools?: () => unknown[]; allowedToolNames?: string[]/; /function setupNativeDirect/,/const servers:/s/{ resources: options.resources }/{ listTools: options.listTools, resources: options.resources }/' "$mcp_suite"
sed -i '/function setupNativeDirect/,/function declaredToolNames/{
    s/const url = await serveMcpFixture(pair, () => servers.push(pair.server));/const onInitialize = () => servers.push(pair.server);\n        const endpoint = options.stdio ? await serveMcpStdioFixture(pair, onInitialize) : { url: await serveMcpFixture(pair, onInitialize, options.listChanges) };/
    s/\.\.\.config, url, exposure/...config, ...endpoint, exposure/
    s/listTools?: () => unknown\[\]; allowedToolNames/stdio?: boolean; listChanges?: boolean; listTools?: () => unknown[]; allowedToolNames/
    s/listTools?: () => unknown\[\]; allowedToolNames/autoEnableCodemode?: boolean; listTools?: () => unknown[]; allowedToolNames/
    s/autoEnableCodemode?: boolean; listTools/instructions?: string; autoEnableCodemode?: boolean; listTools/
    s/instructions?: string; autoEnableCodemode/description?: string; builtInTools?: string[]; withoutToolSearch?: boolean; instructions?: string; autoEnableCodemode/
    s/{ listTools: options.listTools, resources: options.resources }/{ listTools: options.listTools, resources: options.resources, instructions: options.instructions }/
    s/nativeMcpServers: { docs:/nativeMcpAutoEnableCodemode: options.autoEnableCodemode, nativeMcpServers: { docs:/
    s/options.allowedToolNames?.filter((name) => name === "codemode")/options.allowedToolNames/
    s/initialActiveToolNames: options.allowedToolNames ?? \[\]/initialActiveToolNames: options.allowedToolNames ?? options.builtInTools ?? []/
    s/allowedToolNames: options.allowedToolNames, excludedToolNames: options.excludedToolNames,/allowedToolNames: options.allowedToolNames, excludedToolNames: options.excludedToolNames, sessionManager: options.sessionManager,/
    s/description?: string; builtInTools/description?: string; sessionManager?: Harness["sessionManager"]; builtInTools/
    s/nativeMcpAutoEnableCodemode: options.autoEnableCodemode,/nativeMcpAllowSearch: !options.withoutToolSearch, nativeMcpAutoEnableCodemode: options.autoEnableCodemode,/
    s/docs: { toolExposure:/docs: { description: options.description, toolExposure:/
    s/return { harness, servers, calls };/const notifications: string[] = [];\n        await harness.session.bindExtensions({ uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }) });\n        return { harness, servers, calls, notifications };/
}' "$mcp_suite"
rpc_unknown="$suite/regressions/5868-rpc-unknown-command-id.test.ts"
{
    printf '%s\n' 'import { describe, expect, test } from "vitest";' \
        'import { startRpc } from "../simulation-rpc-extension.ts";'
    sed -n '/^describe(/p; /^[[:space:]]*test("preserves the request id/p' "$rpc_unknown"
    printf '%s\n' '        const rpc = await startRpc({ extension: false });' \
        '        const reply = await rpc.send({ id: "test", type: "foobar" }, false);'
    sed -n '/expect(parseOutputLines()).toContainEqual({/,/^[[:space:]]*});/p' "$rpc_unknown" |
        sed 's/expect(parseOutputLines()).toContainEqual(/expect(reply).toEqual(/'
    printf '%s\n' '    });' '});'
} >"$rpc_unknown.native"
mv "$rpc_unknown.native" "$rpc_unknown"
cp "$root/tests/simulation-print-extension.ts" "$suite"
cp "$root/tests/"simulation-{interactive-shutdown.{ts,py},lost-tty.c} "$suite"
shutdown="$suite/regressions/5080-signal-shutdown-extension-cleanup.test.ts"
sed -i \
    -e '1i import { interactiveShutdown, lostTerminalModes, shutdownOrder } from "../simulation-interactive-shutdown.ts";' \
    -e '/test("signal-triggered shutdown emits session_shutdown before terminal writes"/,/^\s\{1\}});/c\	test("signal-triggered shutdown emits session_shutdown before terminal writes", async () => {\n		expect(shutdownOrder(await interactiveShutdown("signal"))).toEqual(["dispose", "stop"]);\n	});' \
    -e '/test("interactive quit stops the TUI before emitting session_shutdown"/,/^\s\{1\}});/c\	test("interactive quit stops the TUI before emitting session_shutdown", async () => {\n		expect(shutdownOrder(await interactiveShutdown("quit"))).toEqual(["stop", "dispose"]);\n	});' \
    -e '/test("interactive quit prints a resume hint for persisted sessions"/,/^\s\{1\}});/c\	test("interactive quit prints a resume hint for persisted sessions", async () => {\n		const output = await interactiveShutdown("quit");\n		expect(shutdownOrder(output)).toEqual(["stop", "dispose"]);\n		expect(output).toMatch(/To resume this session:.*\\r?\\npi .* --session test-session\\r?\\n/);\n	});' \
    -e '/test("signal-triggered shutdown does not print a resume hint"/,/^\s\{1\}});/c\	test("signal-triggered shutdown does not print a resume hint", async () => {\n		expect(await interactiveShutdown("signal")).not.toContain("To resume this session:");\n	});' \
    -e 's/\["\(std[a-z]*\)", process\.std[a-z]*, /["\1", /' \
    -e 's/async (_name, stream, message, code) => {/async (_name, message, _code) => {\n			const { code, crashes, entries } = await interactiveShutdown(lostTerminalModes[message]);\n			expect(code).toBe(129);\n			expect(crashes.map(({ kind }) => kind)).toEqual(["terminal_lost"]);\n			expect(entries.filter(({ customType }) => customType === "shutdown")).toHaveLength(1);\n			return;/' \
    -e '/test("re-entrant shutdown is a no-op"/,/^\s\{1\}});/c\	test("re-entrant shutdown is a no-op", async () => {\n		const { code, seconds, entries } = await interactiveShutdown("twice");\n		expect(code).toBe(143);\n		expect(seconds).toBeGreaterThan(1.5);\n		expect(entries.filter(({ customType }) => customType === "shutdown")).toHaveLength(1);\n	});' \
    -e '/test("repeated errors run session cleanup once"/,/^\s\{1\}});/c\	test("repeated errors run session cleanup once", async () => {\n		const { crashes, entries } = await interactiveShutdown("lost");\n		expect(crashes).toHaveLength(1);\n		expect(entries.filter(({ customType }) => customType === "shutdown")).toHaveLength(1);\n	});' \
    -e '/test("hung session cleanup is cut off by the exit timeout"/,/^\s\{1\}});/c\	test("hung session cleanup is cut off by the exit timeout", async () => {\n		const { code, seconds } = await interactiveShutdown("hung");\n		expect(code).toBe(129);\n		expect(seconds).toBeGreaterThan(4.9);\n		expect(seconds).toBeLessThan(7);\n	}, 15000);' \
    -e '/test("a running shutdown (SIGHUP) is not cut short, only bounded"/,/^\s\{1\}});/c\	test("a running shutdown (SIGHUP) is not cut short, only bounded", async () => {\n		const { code, seconds, crashes } = await interactiveShutdown("signal-lost");\n		expect(code).toBe(129);\n		expect(crashes).toEqual([]);\n		expect(seconds).toBeGreaterThan(4.9);\n		expect(seconds).toBeLessThan(7);\n	}, 15000);' \
    -e '/test("other stdin errors still crash"/,/^\s\{1\}});/c\	test("other stdin errors still crash", async () => {\n		const { code, crashes } = await interactiveShutdown("read-other");\n		expect(code).toBe(1);\n		expect(crashes).toEqual([]);\n	});' \
    "$shutdown"
sed -i \
    -e '1i import { interactiveShutdown } from "../simulation-interactive-shutdown.ts";' \
    -e '/test("keeps signal handlers registered while signal-triggered cleanup is pending"/,/^\s\{1\}});/c\	test("keeps signal handlers registered while signal-triggered cleanup is pending", async () => {\n		const { code, seconds, entries } = await interactiveShutdown("twice");\n		expect(code).toBe(143);\n		expect(seconds).toBeGreaterThan(1.5);\n		expect(entries.filter(({ customType }) => customType === "shutdown")).toHaveLength(1);\n	});' \
    "$suite/regressions/5724-sigterm-signal-exit.test.ts"
sed -i -e 's/options.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);/await options.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);/' \
    -e 's/harness.session.isBashRunning/await harness.session.isBashRunning/g' \
    -e 's/harness.session.abortBash();/await harness.session.abortBash();/g' \
    "$suite/agent-session-bash-persistence.test.ts"
print_start="$suite/print-mode-session-start-events.test.ts"
{
    printf '%s\n' 'import { describe, expect, test } from "vitest";' 'import type { ExtensionAPI } from "../../src/index.ts";' \
        'import { printWithExtension } from "./simulation-print-extension.ts";'
    sed -n '/^describe(/p; /^[[:space:]]test("streams entries/p' "$print_start"
    printf '%s\n' '        const { exitCode, output } = await printWithExtension('
    sed -n '/(pi: ExtensionAPI) => {/,/^[[:space:]]*},$/p' "$print_start" | sed ':a;N;$!ba;s/$/\n            });\n        }, ["\/renew"]);/'
    sed -n '/expect(exitCode).toBe(0);/,$p' "$print_start" | sed '/const output = parseOutputLines();/d'
} >"$print_start.native"
mv "$print_start.native" "$print_start"
cp "$root/tests/simulation-model-selector.ts" "$suite"
model_picker="$suite/regressions/6999-models-json-hot-reload.test.ts"
{
    sed -n '1,3p' "$model_picker"
    printf '%s\n' 'import { afterEach, describe, expect, it } from "vitest";' \
        'import { modelSelectorRuntime } from "../simulation-model-selector.ts";'
    sed -n '/^function modelsJson/,$p' "$model_picker" | sed \
        -e '/^[[:space:]]*beforeAll(/,/^[[:space:]]*});/d' \
        -e '/^[[:space:]]*beforeEach(/,/^[[:space:]]*});/d' \
        -e 's/getModelRuntime(await createModelRegistry(AuthStorage.inMemory(), modelsPath))/await modelSelectorRuntime(tempDir, { modelsPath })/' \
        -e 's/expect(modelRuntime.getModel(/expect(await modelRuntime.getModel(/' \
        -e '/const { tui, renderedAfterRefresh } =/,/const rendered = stripAnsi/c\        const selector = await modelRuntime.openSelector();\n        const rendered = (await selector.render(120)).join("\\n");'
} >"$model_picker.native"
mv "$model_picker.native" "$model_picker"
model_filter="$suite/regressions/7209-model-selector-filter-resets-selection.test.ts"
{
    printf '%s\n' 'import { describe, expect, it } from "vitest";' \
        'import { modelSelectorRuntime } from "../simulation-model-selector.ts";'
    sed -n '/^\/\*\* Return the model id/,/^describe(/p' "$model_filter"
    sed -n '/^[[:space:]]*it("moves selection/,$p' "$model_filter" | sed \
        -e 's/await createHarness(/await modelSelectorRuntime(process.cwd(), /' \
        -e '/harnesses.push(harness);/d' \
        -e 's/harness.getModel(/(await harness.getModel("faux", /' \
        -e 's/)!;/))!;/' \
        -e '/const selector = new ModelSelectorComponent(/,/^[[:space:]]*);/c\        const selector = await harness.openSelector(current);' \
        -e '/await vi.waitFor(/,/^[[:space:]]*});/c\        expect((await selector.render(120)).join("\\n")).toContain("Model catalogs refreshed.");' \
        -e 's/stripAnsi(selector.render(120).join("\\n"))/(await selector.render(120)).join("\\n")/g' \
        -e 's/selector.handleInput(/await selector.handleInput(/' \
        | sed '/it("moves selection to the first row in the Scoped tab/,$s/openSelector(current)/openSelector(alpha1, [alpha2, alpha3, alpha1])/'
} >"$model_filter.native"
mv "$model_filter.native" "$model_filter"
scoped_order="$suite/regressions/3217-scoped-model-order.test.ts"
sed -i \
    -e 's#import { ModelSelectorComponent }.*#import { modelSelectorRuntime } from "../simulation-model-selector.ts";#' \
    -e '/import { ScopedModelsSelectorComponent }/d' \
    -e '/import { setKeybindings/d' \
    -e '/import { KeybindingsManager }/d' \
    -e '/import { initTheme }/d' \
    -e '/import { createHarness,/d' \
    -e 's/afterEach, beforeAll, beforeEach, //' \
    -e '/import { stripAnsi }/d' \
    -e '/^function createFakeTui(/,/^}/d' \
    -e '/^[[:space:]]*const harnesses:/d' \
    -e '/^[[:space:]]*\(beforeAll\|beforeEach\|afterEach\)(/,/^[[:space:]]*});/d' \
    -e 's/await createHarness(/await modelSelectorRuntime(process.cwd(), /' \
    -e '/harnesses.push(harness);/d' \
    -e 's/harness.getModel(/(await harness.getModel("faux", /; s/)!;/))!;/' \
    -e 's/new ScopedModelsSelectorComponent(/await harness.openScopedOrder(/' \
    -e 's/selector.handleInput(/await selector.handleInput(/' \
    -e '/const selector = new ModelSelectorComponent(/,/^[[:space:]]*);/c\        const selector = await harness.openSelector(modelOne, [modelTwo, modelOne, modelThree]);' \
    -e 's/stripAnsi(selector.render(120).join("\\n"))/(await selector.render(120)).join("\\n")/g' \
    -e 's/await vi.waitFor(() => {/await vi.waitFor(async () => {/' "$scoped_order"
cp "$root/tests/simulation-login.ts" "$suite"
login="$suite/regressions/5433-extension-oauth-prompt-input.test.ts"
{
    printf '%s\n' 'import { describe, expect, test } from "vitest";' \
        'import { createLoginDialog } from "../simulation-login.ts";'
    sed -n '/^function countRenderedValue/,$p' "$login" | sed \
        -e '/^[[:space:]]*beforeAll(/,/^[[:space:]]*});/d' \
        -e '/^[[:space:]]*beforeEach(/,/^[[:space:]]*});/d' \
        -e '/test(/s/, () => {$/, async () => {/' \
        -e 's/const dialog = createDialog();/const dialog = await createLoginDialog("Prompt Repro");/' \
        -e 's/^[[:space:]]*dialog.handleInput/\t\tawait dialog.handleInput/' \
        -e 's/^[[:space:]]*dialog.show\(Auth\|Info\|Details\)/\t\tawait dialog.show\1/' \
        -e 's/^[[:space:]]*dialog.showPrompt/\t\tvoid dialog.showPrompt/' \
        -e 's/renderDialog(dialog)/(await dialog.render(120))/'
} >"$login.native"
mv "$login.native" "$login"
cp "$root/tests/simulation-transcript.ts" "$suite"
transcript="$suite/regressions/4167-thinking-toggle-pending-tool-render.test.ts"
{
    printf '%s\n' 'import type { AgentMessage } from "@earendil-works/pi-agent-core";' \
        'import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";' \
        'import type { SessionEntry } from "../../../src/core/session-manager.ts";' \
        'import { describe, expect, test } from "vitest";' \
        'import { createTranscript } from "../simulation-transcript.ts";'
    sed -n '/^const TOOL_CALL_ID/,/^type RenderSessionItems/{ /^type RenderSessionItems/!p; }; /^function createAssistantToolCallMessage/,/^function renderChat/{ /^function renderChat/!p; }; /^describe(/,$p' "$transcript" | sed \
        -e '/beforeAll(/,/^[[:space:]]*});/d' \
        -e 's/const fakeThis = createFakeInteractiveModeThis();/const transcript = await createTranscript();/' \
        -e '/const renderSessionEntries = (/,/).renderSessionEntries;/d' \
        -e '/const handleEvent = /d' \
        -e 's/renderSessionEntries.call(fakeThis, /const initial = await transcript.load(/' \
        -e 's/await handleEvent.call(fakeThis, /const completed = await transcript.event(/' \
        -e 's/expect(fakeThis.pendingTools.has(TOOL_CALL_ID)).toBe(true);/expect(initial.pending).toContain(TOOL_CALL_ID);/' \
        -e 's/expect(fakeThis.pendingTools.has(TOOL_CALL_ID)).toBe(false);/expect(completed.pending).not.toContain(TOOL_CALL_ID);/' \
        -e 's/renderChat(fakeThis.chatContainer)).toContain("FINAL_RESULT")/completed.lines.join("\\n")).toContain("FINAL_RESULT")/' \
        -e '/test("does not keep completed/s/, () => {/, async () => {/' \
        -e 's/renderSessionEntries.call(/const completed = await transcript.load(/' \
        -e '/^[[:space:]]*fakeThis,$/d' \
        -e 's/expect(fakeThis.pendingTools.size).toBe(0);/expect(completed.pending).toHaveLength(0);/' \
        -e 's/renderChat(fakeThis.chatContainer)).toContain("HISTORICAL_RESULT")/completed.lines.join("\\n")).toContain("HISTORICAL_RESULT")/'
} >"$transcript.native"
mv "$transcript.native" "$transcript"
bash_transcript="$suite/regressions/8611-thinking-toggle-pending-bash-output.test.ts"
{
    printf '%s\n' 'import { describe, expect, test } from "vitest";' \
        'import { createTranscript } from "../simulation-transcript.ts";'
    sed -n '/^describe(/,$p' "$bash_transcript" | sed \
        -e '/beforeAll(/,/^[[:space:]]*});/d' \
        -e '/test("preserves partial/s/, () => {/, async () => {/' \
        -e '/const ui = /,/expect(renderChat(chatContainer)).toContain("first");/c\        const transcript = await createTranscript();\n        const toolCallId = "tool-8611";\n        await transcript.event({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "echo first; sleep 10" } });\n        const before = await transcript.event({ type: "tool_execution_update", toolCallId, partialResult: { content: [{ type: "text", text: "first" }], isError: false } });\n        expect(before.lines.join("\\n")).toContain("first");' \
        -e 's/toggleThinkingBlockVisibility.call(fakeThis);/expect(await transcript.toggleThinking()).toBe(true);\n        const after = await transcript.snapshot();/' \
        -e '/expect(fakeThis.settingsManager.setHideThinkingBlock)/d' \
        -e 's/expect(chatContainer.children).toContain(component);/expect(after.pending).toContain(toolCallId);/' \
        -e 's/renderChat(chatContainer)/after.lines.join("\\n")/'
} >"$bash_transcript.native"
mv "$bash_transcript.native" "$bash_transcript"
cp "$root/tests/simulation-extension-realpath.ts" "$suite/regressions/8092-extension-realpath-jiti.test.ts"
cp "$root/tests/simulation-extension-models.ts" "$suite/regressions/11156-pi-ai-models-virtual-module.test.ts"
cp "$root/tests/simulation-extension-lazy.ts" "$suite/regressions/9540-extension-loader-lazy.test.ts"
cp "$root/tests/simulation-extension-tools.ts" "$suite"
builtin_tools="$suite/regressions/3592-no-builtin-tools-keeps-extension-tools.test.ts"
{
    printf '%s\n' 'import { describe, expect, it } from "vitest";' 'import { toolSession } from "../simulation-extension-tools.ts";'
    sed -n '/^describe(/p; /^\s*it("keeps extension tools active/,/^\s*it("propagates noTools through service-based session creation"/p' "$builtin_tools" |
        sed -e 's/createSession({ noTools: "builtin" })/toolSession(["--no-builtin-tools", "--no-extensions"])/' \
            -e 's/createSession({ noTools: "all" })/toolSession(["--no-tools"])/' -e '/session.dispose();/d'
    printf '%s\n' '        const session = await toolSession(["--no-builtin-tools"], false);'
    sed -n '/noTools: "builtin",/,/^});/{ /noTools: "builtin",/d; /^\s*});$/d; /session.dispose();/d; /expect(/p; }' "$builtin_tools"
    printf '%s\n' '    });' '});'
} >"$builtin_tools.native"
mv "$builtin_tools.native" "$builtin_tools"
allowlist="$suite/regressions/2835-tools-allowlist-filters-extension-tools.test.ts"
{
    printf '%s\n' 'import { describe, expect, it } from "vitest";' 'import { toolSession } from "../simulation-extension-tools.ts";'
    sed -n '/^describe(/p; /^\s*it("allows only explicitly listed/,$p' "$allowlist" |
        sed -e 's/createSession(\["read", "dynamic_tool"\])/toolSession(["--tools", "read,dynamic_tool"])/' \
            -e 's/createSession(\[\])/toolSession(["--tools", ""])/' -e '/session.dispose();/d'
} >"$allowlist.native"
mv "$allowlist.native" "$allowlist"
exclude_tools="$suite/regressions/5109-exclude-tools.test.ts"
{
    printf '%s\n' 'import { describe, expect, it } from "vitest";' 'import { toolSession } from "../simulation-extension-tools.ts";'
    sed -n '/^function toolNames/,$p' "$exclude_tools" | sed \
        -e 's/const extensionFactories: ExtensionFactory\[\] = \[/const factory =/' \
        -e '/^\s*},$/s/},$/}/' -e '/^\s*\];$/c\    ;' \
        -e 's/Type.Object({})/{ type: "object", properties: {} }/g' \
        -e 's/const harness = await createHarness({/const flags = {/' \
        -e '/^\s*initialActiveToolNames:\|^\s*extensionFactories,$/d' \
        -e '/^\s*try {$/c\        const session = await toolSession([...(flags.allowedToolNames ? ["--tools", flags.allowedToolNames.join(",")] : []), "--exclude-tools", flags.excludedToolNames.join(",")], factory);' \
        -e '/const flags = {/,/^\s*});$/s/^\s*});$/        } as { allowedToolNames?: string[]; excludedToolNames: string[] };/' \
        -e '/await harness.session.bindExtensions/d' -e '/} finally {/,/^\s*}$/d' \
        -e 's/harness.session\./session./g'
} >"$exclude_tools.native"
mv "$exclude_tools.native" "$exclude_tools"
user_bash="$suite/regressions/9068-user-bash-fail-closed.test.ts"
{
    printf '%s\n' 'import { existsSync } from "node:fs";' 'import { writeFile } from "node:fs/promises";' 'import { join } from "node:path";' \
        'import { startRpc } from "../simulation-rpc-extension.ts";'
    sed '/^describe("RPC user_bash/,$d' "$user_bash" | sed \
        -e 's/extension: (pi: ExtensionAPI) => void;/extension: string;/' \
        -e 's/extension: (pi) => {/extension: `(pi) => {/' \
        -e '/extension: `/,/^\s*},$/s/^\(\s*\)},$/\1}`,/'
    printf '%s\n' 'describe("RPC user_bash failure handling (#9068)", () => {' \
        '    for (const { name, extension, error, executeCount } of rpcCases) test(name, async () => {' \
        '        const rpc = await startRpc({ extension: async (root) => {' \
        '            const path = join(root, "user-bash.ts");' \
        '            await writeFile(path, `export default (${extension});`);' \
        '            return path;' \
        '        } });' \
        '        const response = await rpc.send({ id: "bash-request", type: "bash", command: "touch bash-ran && printf '\''local output'\''" }, !error);' \
        '        expect(response).toMatchObject({ id: "bash-request", type: "response", command: "bash", success: !error,' \
        '            ...(error ? { error: expect.stringContaining(error) } : { data: localResult }) });' \
        '        if (error) expect(rpc.records).toContainEqual(expect.objectContaining({ type: "extension_error", event: "user_bash", error: expect.stringContaining(error) }));' \
        '        expect((await rpc.entries()).filter(({ message }) => message?.role === "bashExecution")).toHaveLength(executeCount);' \
        '        expect(existsSync(join(rpc.root, "bash-ran"))).toBe(executeCount > 0);' \
        '        expect(rpc.records.some(({ type }) => type === "bash_execution_update")).toBe(executeCount > 0);' \
        '    });' '});'
    sed -n '/^describe("Interactive user_bash/,$p' "$user_bash"
} >"$user_bash.native"
mv "$user_bash.native" "$user_bash"
cp "$root/tests/simulation-branch-oauth.ts" "$suite/regressions/11520-sdk-summary-oauth-auth.test.ts"
codemode="$suite/agent-session-codemode.test.ts"
sed -i '/it("reports script failures as results that keep partial output and the calls that ran"/,+1s/await setup()/await setup(undefined, true)/;
    /it("attaches only the images the script passes to image()"/,+1s/await setup()/await setup(undefined, true)/;
    /it("routes nested calls through extension hooks"/,/^[[:space:]]*\]);/s/^[[:space:]]*\]);$/        ], true);/;
    /it("adds the usage of nested results to the codemode result"/,/^[[:space:]]*});/{
        s/await setup(\[\(.*\)\]);/await setup([\1], true);/
        s/harness.session.getSessionStats().cost/(await harness.session.getSessionStats()).cost/
    };
    /it("keeps structured content that tool_result handlers replace along with the content"/,/^[[:space:]]*\]);/s/^[[:space:]]*\]);$/        ], true);/;
    /it("summarizes \(union and multi-line output types instead of inlining them\|output fields behind local schema references\)"/,/^[[:space:]]*const description =/{
        s/^[[:space:]]*\]);$/        ], true);/
        s/harness.session.setActiveToolsByName(/await harness.session.setActiveToolsByName(/
    };
    s/async function setup(extensionFactories?: HarnessOptions\["extensionFactories"\])/async function setup(extensionFactories?: HarnessOptions["extensionFactories"], nativeCodemode = true)/;
    s/extensionFactories: \[createCodemodeExtension(), registerTools/nativeCodemode, extensionFactories: [...(nativeCodemode ? [] : [createCodemodeExtension()]), registerTools/' "$codemode"
sed -i '/it("marks where each text item starts/,/const harness = await setup();/s/const harness = await setup();/const harness = await createHarness({ initialActiveToolNames: ["codemode"] }); harnesses.push(harness);/' "$codemode"
sed -i -e '/it("resolves bash calls to structured results/,/harnesses.push(harness);/{ /extensionFactories: \[createCodemodeExtension()\],/d; }' \
    -e '/it("resolves read calls to text/,/harnesses.push(harness);/{ /extensionFactories: \[createCodemodeExtension()\],/d; }' "$codemode"
sed -i '/^\s*it("applies the timeout_ms option/,/^\s*it("resolves bash calls/{ /^\s*it("resolves bash calls/!d; }' "$codemode"
sed -i '/^describe("codemode options and store"/,$ { /extensionFactories: \[createCodemodeExtension()\],/d; }' "$codemode"
sed -i '/it("presents callable tools per codemode.mode"/,/^\t});/s/harness.session.setActiveToolsByName(/await harness.session.setActiveToolsByName(/' "$codemode"
sed -i '/^describe("codemode models"/,$ { s/initialActiveToolNames: \["codemode"\],/initialActiveToolNames: ["codemode"], nativeCodemode: true,/;
    s/harness.session.setActiveToolsByName(/await harness.session.setActiveToolsByName(/;
    s/expect(harness.session.getSessionStats()/expect((await harness.session.getSessionStats())/; }' "$codemode"
sed -i -e 's|from "../../src/extensions/codemode/execute.ts"|from "./simulation-codemode-store.ts"|' \
    -e '/runs without a session/,/^\s*});/{ /const tool = createCodemodeTool();/d; s/await tool.execute("direct", { code: increment })/await runSessionless(increment)/; }' \
    -e 's/it("folds store entries from the root, ignoring malformed data", () => {/it("folds store entries from the root, ignoring malformed data", async () => {/' \
    -e 's/^\s*readCodemodeStore(/            await readCodemodeStore(/' \
    -e '1i import { runSessionless } from "./simulation-codemode-store.ts";' "$codemode"
cp "$root/tests/simulation-codemode-store.ts" "$suite"
sed -i 's/= harness.session.getSessionStats();/= await harness.session.getSessionStats();/' "$suite/agent-session-extension-usage.test.ts"
sed -i '/it("manually compacts using an extension-provided summary"/,/^[[:space:]]*it("/{ s/= harness.session.getSessionStats();/= await harness.session.getSessionStats();/; }' \
    "$suite/agent-session-compaction.test.ts"
runtime="$suite/agent-session-runtime.test.ts"
sed -i '/^\s*it("keeps a custom session directory/,/^});/{ /^});/!d; }' "$runtime"
sed -i '1i import { forkCases } from "./simulation-runtime-fork.ts";' "$runtime"
sed -i '/^});/i\	forkCases();' "$runtime"
cp "$root/tests/simulation-runtime-fork.ts" "$suite"
cp "$root/tests/simulation-theme-export.ts" "$suite/regressions/5596-missing-theme-export.test.ts"
rpc_start="$suite/regressions/10470-rpc-session-replacement-start-once.test.ts"
{
    printf '%s\n' 'import { describe, expect, test } from "vitest";' 'import { startRpc } from "../simulation-rpc-extension.ts";'
    sed -n '/^describe(/p; /^[[:space:]]test("streams entries/,$p' "$rpc_start" |
        sed -e 's/const { starts } = await startRpc()/const { starts, streamedStartEntries, expectOneStart } = await startRpc()/' \
            -e 's/expect(starts)/expect(await starts())/' \
            -e 's/const { runtime, starts } = await startRpc()/const { send, promptOnce, expectOneStart } = await startRpc()/' \
            -e 's/promptOnce(runtime)/promptOnce()/g' \
            -e 's/runtime.session.sessionFile/(await send({ type: "get_state" })).data?.sessionFile/' \
            -e 's/expectOneStart(starts, /expectOneStart(/'
} >"$rpc_start.native"
mv "$rpc_start.native" "$rpc_start"
sed -i -e 's|from "../../../src/core/messages.ts"|from "../simulation-json-event.ts"|' \
    -e 's/= convertToLlm(/= await convertToLlm(/' \
    "$suite/regressions/8537-custom-message-tool-result-ordering.test.ts"
sed -i -e 's|from "../../../src/modes/json-event.ts"|from "../simulation-json-event.ts"|' \
    -e 's/expect(toJsonEvent(/expect(await toJsonEvent(/' -e 's/= toJsonEvent(update);/= await toJsonEvent(update);/' \
    -e 's/sessionUpdates.map((event) => toJsonEvent(event))/await Promise.all(sessionUpdates.map(toJsonEvent))/' \
    "$suite/regressions/"{7290-json-stream-linear,7911-json-stream-usage,7925-toolcall-start-metadata}.test.ts
sed -i 's|from "../../../src/core/tools/find.ts"|from "../simulation-find.ts"|' \
    "$suite/regressions/"{3302-find-path-glob,3303-find-nested-gitignore,6104-find-root-relativization,12066-find-ancestor-glob}.test.ts
sed -i -e 's/it(\(.*\), () => {/it(\1, async () => {/' -e 's/expect(relativizeFindResultPath(/expect(await relativizeFindResultPath(/' \
    "$suite/regressions/6104-find-root-relativization.test.ts"
sed -i 's|from "../../../src/core/session-manager.ts"|from "../simulation-session-discovery.ts"|' \
    "$suite/regressions/7497-session-discovery-symlink.test.ts"
sed -i -e 's|import { type SessionEntry, sessionEntryToContextMessages } from "../../src/core/session-manager.ts";|import type { SessionEntry } from "../../src/core/session-manager.ts";\nimport { sessionEntryToContextMessages } from "./simulation-session-discovery.ts";|' \
    -e 's/it("\(.*when loading .*\)", () => {/it("\1", async () => {/' \
    -e 's/= sessionEntryToContextMessages(/= await sessionEntryToContextMessages(/' \
    "$suite/lax-message-content.test.ts"
sed -i -e 's|from "../../../src/cli/args.ts"|from "../simulation-cli.ts"|' \
    -e 's/const parsed = parseArgs(/const parsed = await parseArgs(/' \
    -e 's/it("stops parsing options while retaining @file handling", () => {/it("stops parsing options while retaining @file handling", async () => {/' \
    "$suite/regressions/7269-cli-end-of-options.test.ts"
sed -i -e 's|from "../../../src/core/settings-manager.ts"|from "../simulation-settings.ts"|' \
    -e 's/it("preserves global provider settings not overridden by the project", () => {/it("preserves global provider settings not overridden by the project", async () => {/' \
    -e 's/expect(settingsManager.getProviderRetrySettings()/expect(await settingsManager.getProviderRetrySettings()/' \
    "$suite/regressions/7572-provider-retry-settings-merge.test.ts"
sed -i -e 's|from "../../../src/core/settings-manager.ts"|from "../simulation-settings.ts"|' \
    -e 's|from "../../../src/core/resource-loader.ts"|from "../simulation-resources.ts"|' \
    -e 's/= SettingsManager.inMemory(/= await SettingsManager.inMemory(/' \
    "$suite/regressions/3616-settings-inmemory-reload.test.ts"
sed -i -e 's|from "../../../src/core/settings-manager.ts"|from "../simulation-settings.ts"|' \
    -e 's|from "../../../src/utils/frontmatter.ts"|from "../simulation-settings.ts"|' \
    -e 's|from "../../../src/utils/text.ts"|from "../simulation-settings.ts"|' \
    -e 's/expect(splitBom(/expect(await splitBom(/' \
    -e 's/expect(parseFrontmatter(/expect(await parseFrontmatter(/' \
    -e 's/= SettingsManager.create(/= await SettingsManager.create(/' \
    "$suite/regressions/8337-utf8-bom-parsing.test.ts"
sed -i 's|from "../../../src/core/tools/bash.ts"|from "../simulation-bash.ts"|' \
    "$suite/regressions/"{11613-bash-timeout-after-shell-exit,5208-late-bash-output}.test.ts
cp "$root/tests/simulation-bash-drain.ts" "$suite/regressions/5303-bash-output-truncation.test.ts"
sed -i -e 's|import { type CompactionEntry, SessionManager } from "../../../src/core/session-manager.ts";|import type { CompactionEntry } from "../../../src/core/session-manager.ts";\nimport { SessionManager } from "../simulation-session-fork.ts";|' \
    -e 's/it("preserves compaction context when a fork removes the boundary label", () => {/it("preserves compaction context when a fork removes the boundary label", async () => {/' \
    -e 's/= SessionManager.inMemory()/= await SessionManager.inMemory()/' \
    -e 's/= session.append/= await session.append/' \
    -e 's/session.createBranchedSession(/await session.createBranchedSession(/' \
    "$suite/regressions/8989-fork-compaction-label-boundary.test.ts"
sed -i 's|from "../../../src/core/resource-loader.ts"|from "../simulation-inline-extensions.ts"|' \
    "$suite/regressions/6260-inline-extension-naming.test.ts"
sed -i 's|from "../../../src/core/resource-loader.ts"|from "../simulation-resources.ts"|' \
    "$suite/regressions/2781-skill-collision-precedence.test.ts"
reload_settings="$suite/regressions/2753-reload-stale-resource-settings.test.ts"
{
    sed -n '1,3p' "$reload_settings"
    printf '%s\n' 'import { afterEach, describe, expect, it } from "vitest";' 'import { DefaultResourceLoader } from "../simulation-resources.ts";'
    sed -n '/^describe(/,/writeFileSync(join(promptsDir, "test.md")/p' "$reload_settings"
    printf '%s\n' '        cleanups.push(() => {' \
        '            if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });' \
        '        });' \
        '        const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir, noSkills: true });' \
        '        await loader.startSession();'
    sed -n '/expect(runtime.session.promptTemplates/,$p' "$reload_settings" |
        sed -e 's/runtime.session.promptTemplates/loader.getPrompts().prompts/g' \
            -e 's/runtime.session.reload()/loader.reloadSession()/g' \
            -e 's/runtime.services.settingsManager.getGlobalSettings()/loader.getGlobalSettings()/g'
} >"$reload_settings.native"
mv "$reload_settings.native" "$reload_settings"
sed -i 's|from "../../../src/core/package-manager.ts"|from "../simulation-resources.ts"|' \
    "$suite/regressions/7187-malformed-package-manifest.test.ts"
sed -i -E 's/^(\s*)((harness\.session|api\?)\.setSessionName\()/\1await \2/' \
    "$suite/regressions/"{3686-session-name-event,5996-session-name-newlines}.test.ts
sed -i -E 's/^(\s*)((harness\.)?session\.setThinkingLevel\()/\1await \2/; s/expect\(harness\.session\.(cycleThinkingLevel|getAvailableThinkingLevels)\(/expect(await harness.session.\1(/' \
    "$suite/"{agent-session-model-extension,virtual-models,regressions/11451-thinking-level-after-tree-navigation}.test.ts
sed -i -E 's/^(\s*)harness\.session\.recordBashResult\(/\1await harness.session.recordBashResult(/' \
    "$suite/agent-session-bash-persistence.test.ts"
sed -i -E 's/expect\(harness\.session\.getContextUsage\(\)\?\./expect((await harness.session.getContextUsage())?./' \
    "$suite/"{agent-session-boundaries,virtual-models}.test.ts
sed -i -z 's/harness\.sessionManager\n\s*\.buildSessionProjection()/\(await harness.sessionManager.buildSessionProjection()\)/g' \
    "$suite/agent-session-boundaries.test.ts"
sed -i -E 's/expect\(runtime\.(getProviderAuthStatus|hasConfiguredAuth)\(/expect(await runtime.\1(/' \
    "$suite/regressions/12164-stored-command-key-auth-status.test.ts"
sed -i -e 's/const continueSpy = vi.spyOn(harness.session.agent, "continue");/const runsBeforePrompt = harness.eventsOfType("agent_start").length;/' \
    -e 's/expect(continueSpy).not.toHaveBeenCalled();/expect(harness.eventsOfType("agent_start")).toHaveLength(runsBeforePrompt + 1);/' \
    "$suite/regressions/pre-prompt-compaction-no-continue.test.ts"
cp "$root/tests/"simulation-{native-cases.ts,terminal.py} "$suite"
node "$root/tests/simulation-native-cases.mjs" "$suite"
sed -i '/globals: true,/a\            setupFiles: [fileURLToPath(new URL("./test/suite/simulation-setup.ts", import.meta.url))],' \
    "$copy/packages/coding-agent/vitest.config.ts"
cd "$copy"
if (($#)); then
    # Name test files to run only those, with the readable reporter and no score.
    exec_filters=("${@/#/packages/coding-agent/test/suite/}")
    ./test.sh env "PI_RATTLE_SIMULATION=$binary" "PI_RATTLE_RELEASE=$release" node node_modules/vitest/dist/cli.js --run \
        --project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated "${exec_filters[@]}"
    exit
fi
report="$root/build/simulation-results.json"
log="$root/build/simulation-suite.log"
rm -f -- "$report"
status=0
./test.sh env "PI_RATTLE_SIMULATION=$binary" "PI_RATTLE_RELEASE=$release" node node_modules/vitest/dist/cli.js --run \
    --project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated \
    --reporter=json --outputFile="$report" packages/coding-agent/test/suite >"$log" 2>&1 || status=$?
if [[ ! -f $report ]]; then
    tail -n 40 "$log" >&2
    exit 2
fi
node "$root/tests/simulation-summary.mjs" "$report" "$status"
