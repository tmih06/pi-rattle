// What cases check that reach into Pi's own objects, done with the native release: the same extension code runs in it,
// and what it notes in the session or shows in the terminal is compared. `simulation-native-cases.mjs` puts these in
// place of the bodies of the cases with the same names.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters as stripAnsi } from "node:util";
import { expect, vi } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

type Entry = { type: string; customType?: string; data?: unknown; message?: { role: string; content?: unknown; usage?: { cost: { total: number } } } };

/** The release in RPC mode with extensions of the given sources. */
function start(sources: string | string[], options: Parameters<typeof startRpc>[0] = {}) {
    return startRpc({ ...options, async extension(root) {
        const directory = join(root, "agent/extensions");
        await mkdir(directory);
        for (const [index, source] of [sources].flat().entries()) await writeFile(join(directory, `${index}.ts`), source);
        return "";
    } });
}

const notes = (entries: Entry[], type = "note") => entries.filter(({ customType }) => customType === type).map(({ data }) => data);
const roles = (entries: Entry[]) => entries.flatMap(({ type, message }) => (type === "message" && message ? [message.role] : []));

function talk(messages: unknown[] = []) {
    return (messages as Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>).filter(({ role }) => role !== "system")
        .map(({ role, content }) => `${role}:${typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("")}`);
}

const counting = `const state = (globalThis.counts ??= { loads: 0, runs: 0 });
state.loads++;
export default (pi) => {
    state.runs++;
    pi.on("session_start", () => pi.appendEntry("note", { ...state }));
    pi.registerCommand("again", { handler: (args, ctx) => ctx.reload() });
};`;

/** Prompts and waits until the run, if there is one, has ended. */
async function prompt(rpc: Awaited<ReturnType<typeof startRpc>>, message: string) {
    const from = rpc.records.length;
    await rpc.send({ type: "prompt", message });
    await rpc.waitFor(({ type }) => type === "agent_settled", from);
}

const blocking = `export default (pi) => pi.registerTool({ name: "block", label: "Block", description: "Waits until aborted",
    parameters: { type: "object", properties: {} },
    execute: (id, params, signal, onUpdate) => new Promise((resolve) => {
        onUpdate({ content: [{ type: "text", text: "started" }], details: {} });
        signal.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "tool aborted" }], details: {} }), { once: true });
    }) });`;

const run = promisify(execFile);

/** The release in a terminal, which types what the steps say. */
async function terminal(spec: { files?: Record<string, string>; args?: string[]; steps: Array<Record<string, unknown>> }) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native interactive fixture unavailable");
    const fixture = fileURLToPath(new URL("simulation-terminal.py", import.meta.url));
    const { stdout } = await run("python3", [fixture, binary, JSON.stringify(spec)], { timeout: 25000 });
    state.sessions.push({ operations: 1, replies: new Set(["interactive.run"]) });
    return JSON.parse(stdout) as { raw: string; parts: string[]; entries: Entry[]; files: Record<string, string>; root: string };
}

/** An MCP server with one tool, which notes each start. */
const docsServer = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync("starts", "docs ");
createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "initialize") await new Promise((resolve) => setTimeout(resolve, Number(process.env.DELAY ?? 0)));
    const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" } }
        : method === "tools/list" ? { tools: [{ name: "search", description: "Search the docs", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] }
        : { content: [{ type: "text", text: params.arguments.query + " guide" }] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

const docsSearch = "mcp__docs__search";

/** A session whose model loaded the tool of a deferred MCP server with tool_search. */
async function searchedDocs(extension?: string, replies: string[] = [], resumedDelay = 0) {
    const rpc = await startRpc({ toolArgs: [], replies: [`call:tool_search:${JSON.stringify({ query: "search the docs", limit: 1 })}`, "loaded", ...replies], async extension(root) {
        await writeFile(join(root, "docs.mjs"), docsServer);
        // Later connections take longer.
        const command = `DELAY=$([ -e starts ] && echo ${resumedDelay} || echo 0) exec ${process.execPath} docs.mjs`;
        await writeFile(join(root, "agent/mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "sh", args: ["-c", command], cwd: root, exposure: "deferred" } } }));
        if (!extension) return "";
        await writeFile(join(root, "own.ts"), extension);
        return join(root, "own.ts");
    } });
    await prompt(rpc, "load");
    const tools = async () => (await rpc.send({ type: "get_tools" })).data ?? {};
    expect((await tools()).active).toContain(docsSearch);
    const session = (await rpc.send({ type: "get_state" })).data?.sessionFile ?? "";
    return { rpc, tools,
        async resume() {
            await rpc.send({ type: "new_session" });
            expect((await tools()).active).not.toContain(docsSearch);
            await rpc.send({ type: "switch_session", sessionPath: session });
        },
        async registered() { await vi.waitFor(async () => expect((await tools()).all).toContain(docsSearch), { timeout: 3000 }); },
        starts: async () => (await readFile(join(rpc.root, "starts"), "utf8")).trim().split(" "),
    };
}

const reloading = `pi.registerCommand("again", { handler: (args, ctx) => ctx.reload() });`;
const dropLoader = `export default (pi) => {
    ${reloading}
    pi.registerTool({ name: "loader", label: "loader", description: "Loads the extension's tools.", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
    pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "loader")));
};`;

const ready = { wait: "Press ctrl+o to show full startup help" };

const fixtureModels = (...ids: string[]) => JSON.stringify({ providers: { fixture: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "key",
    models: ids.map((id) => ({ id })) } } });
const keys = (...pressed: string[]) => pressed.flatMap((key) => [{ send: key }, { idle: 0.2 }]);
const openScoped = [{ send: "/scoped-models" }, { idle: 0.3 }, { send: "\r" }, { wait: "Model Configuration" }, { idle: 0.3 }];
const scopedModels = (names: string[], steps: Array<Record<string, unknown>>) => terminal({
    files: { "agent/settings.json": JSON.stringify({ enabledModels: names }), "agent/models.json": fixtureModels("demo", "other", "third") },
    steps: [ready, ...openScoped, ...steps],
});

const provider = `{ baseUrl: "https://provider.test/v1", apiKey: "key", api: "openai-completions", models: [{ id: "own" }] }`;
const providers = `ctx.modelRegistry.getAll().map(({ provider }) => provider).filter((name) => name.endsWith("-provider"))`;

export const native = {
    "caches extension modules for cached same-cwd loads but reruns factories": async () => {
        const rpc = await start(counting);
        expect(notes(await rpc.entries())).toEqual([{ loads: 1, runs: 1 }]);
        await rpc.send({ type: "new_session" });
        expect(notes(await rpc.entries())).toEqual([{ loads: 1, runs: 2 }]);
    },
    "clears the cache on resource loader reload": async () => {
        const rpc = await start(counting);
        await rpc.send({ type: "prompt", message: "/again" });
        expect(notes(await rpc.entries())).toEqual([{ loads: 1, runs: 1 }, { loads: 1, runs: 1 }]);
    },
    "keeps the cache scoped to one cwd": async () => {
        const rpc = await start(`import { appendFileSync } from "node:fs";
            const note = (what) => appendFileSync(import.meta.dirname + "/runs", what);
            note("module ");
            export default () => note("factory ");`);
        const other = join(rpc.root, "other");
        await mkdir(other);
        await writeFile(join(other, "s.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "other", timestamp: "2026-01-01T00:00:00.000Z", cwd: other })}\n`);
        await rpc.send({ type: "switch_session", sessionPath: join(other, "s.jsonl") });
        await rpc.send({ type: "new_session" });
        expect(await readFile(join(rpc.agent, "extensions/runs"), "utf8")).toBe("module factory module factory factory ");
    },
    // At the start a failure ends the program, so these extensions only fail when they are loaded again.
    "discards runtime changes and disables the failed API": async () => {
        const rpc = await start([`export default (pi) => pi.registerProvider("working-provider", ${provider});`,
            `export default (pi) => {
                if (!globalThis.again) return;
                globalThis.failed = { pi, calls: 0 };
                pi.events.on("factory-failure", () => globalThis.failed.calls++);
                pi.registerFlag("failed-flag", { type: "boolean", default: true });
                globalThis.failed.during = pi.getFlag("failed-flag");
                pi.unregisterProvider("working-provider");
                pi.registerProvider("failed-provider", ${provider});
                throw new Error("factory failed");
            };`,
            `export default (pi) => {
                pi.registerCommand("again", { handler: () => { globalThis.again = true; } });
                pi.registerCommand("note", { handler: (args, ctx) => {
                    const { failed } = globalThis;
                    pi.events.emit("factory-failure");
                    let late;
                    try { failed.pi.registerFlag("late-flag", { type: "boolean", default: true }); } catch (error) { late = error.message; }
                    pi.appendEntry("note", { during: failed.during, calls: failed.calls, late, flag: pi.getFlag("failed-flag") ?? null, providers: ${providers} });
                } });
            };`]);
        await rpc.send({ type: "prompt", message: "/again" });
        await rpc.send({ type: "new_session" });
        await rpc.send({ type: "prompt", message: "/note" });
        expect(rpc.stderr()).toContain("factory failed");
        expect(notes(await rpc.entries())).toEqual([{ during: true, calls: 0, flag: null, providers: ["working-provider"],
            late: `Extension "${join(rpc.agent, "extensions/1.ts")}" failed to load and its API is no longer active.` }]);
    },
    "does not discard a concurrently loaded factory's provider": async () => {
        const rpc = await start([`export default async (pi) => {
                if (!globalThis.again) return;
                pi.registerProvider("failed-provider", ${provider});
                await new Promise((resolve) => setTimeout(resolve, 20));
                throw new Error("factory failed");
            };`, `export default (pi) => {
                pi.registerProvider("working-provider", ${provider});
                pi.registerCommand("again", { handler: () => { globalThis.again = true; } });
                pi.registerCommand("note", { handler: (args, ctx) => { pi.appendEntry("note", ${providers}); } });
            };`]);
        await rpc.send({ type: "prompt", message: "/again" });
        await rpc.send({ type: "new_session" });
        await rpc.send({ type: "prompt", message: "/note" });
        expect(rpc.stderr()).toContain("factory failed");
        expect(notes(await rpc.entries())).toEqual([["working-provider"]]);
    },
    "rebinds before withSession, targets the replacement session, and invalidates stale pi/ctx": async () => {
        const rpc = await start(`const shared = (globalThis.shared ??= { instances: 0, events: [] });
            export default (pi) => {
                const instance = ++shared.instances;
                pi.on("session_start", () => { shared.events.push("start:" + instance); });
                pi.on("session_shutdown", () => { shared.events.push("shutdown:" + instance); });
                pi.registerCommand("repro", { handler: async (args, ctx) => {
                    const oldFile = ctx.sessionManager.getSessionFile();
                    await ctx.newSession({ parentSession: oldFile, withSession: async (replaced) => {
                        shared.events.push("with:" + instance);
                        const stale = [() => ctx.sessionManager.getSessionFile(), () => pi.sendUserMessage("stale message")]
                            .map((use) => { try { use(); return false; } catch { return true; } });
                        const file = replaced.sessionManager.getSessionFile();
                        shared.result = { events: shared.events, stale, replaced: typeof file === "string" && file !== oldFile };
                        await replaced.sendUserMessage("Hello from the new session!");
                    } });
                } });
                pi.registerCommand("result", { handler: () => { pi.appendEntry("note", shared.result); } });
            };`, { replies: ["hello reply"] });
        await prompt(rpc, "/repro");
        await rpc.send({ type: "prompt", message: "/result" });
        expect(notes(await rpc.entries())).toEqual([{ events: ["start:1", "shutdown:1", "start:2", "with:1"], stale: [true, true], replaced: true }]);
        expect(talk((await rpc.send({ type: "get_messages" })).data?.messages)).toEqual(["user:Hello from the new session!", "assistant:hello reply"]);
    },
    "supports withSession for fork": async () => {
        const rpc = await start(`export default (pi) => pi.registerCommand("fork-it", { handler: async (args, ctx) => {
            await ctx.fork(ctx.sessionManager.getLeafId(), { position: "at", withSession: (replaced) => replaced.sendUserMessage("fork callback message") });
        } });`, { replies: ["seed reply", "fork reply"] });
        await prompt(rpc, "seed");
        await prompt(rpc, "/fork-it");
        expect(talk((await rpc.send({ type: "get_messages" })).data?.messages))
            .toEqual(["user:seed", "assistant:seed reply", "user:fork callback message", "assistant:fork reply"]);
    },
    "supports withSession for switchSession": async () => {
        const rpc = await start(`export default (pi) => pi.registerCommand("switch-it", { handler: async (path, ctx) => {
            await ctx.switchSession(path, { withSession: (replaced) => replaced.sendUserMessage("switch callback message") });
        } });`, { replies: ["root reply", "target reply", "switch reply"] });
        const file = async () => (await rpc.send({ type: "get_state" })).data?.sessionFile ?? "";
        await prompt(rpc, "root");
        const original = await file();
        await rpc.send({ type: "new_session" });
        await prompt(rpc, "target");
        const target = await file();
        await rpc.send({ type: "switch_session", sessionPath: original });
        await prompt(rpc, `/switch-it ${target}`);
        expect(await file()).toBe(target);
        expect(talk((await rpc.send({ type: "get_messages" })).data?.messages))
            .toEqual(["user:target", "assistant:target reply", "user:switch callback message", "assistant:switch reply"]);
    },
    "reports a throwing handler to the extension error listener instead of stderr": async () => {
        const rpc = await start(`export default (pi) => {
            pi.events.on("test:boom", () => { throw new Error("handler failed"); });
            pi.registerCommand("emit", { handler: () => { pi.events.emit("test:boom"); } });
        };`);
        await rpc.send({ type: "prompt", message: "/emit" });
        await rpc.send({ type: "get_state" });
        expect(rpc.records.filter(({ type }) => type === "extension_error")).toEqual([
            expect.objectContaining({ extensionPath: join(rpc.agent, "extensions/0.ts"), event: "events:test:boom", error: "handler failed" }),
        ]);
        expect(rpc.stderr()).toBe("");
    },
    "drops an error from a handler that fails after its session was disposed": async () => {
        const rpc = await start(`export default (pi) => {
            pi.events.on("test:late", async () => { await new Promise((resolve) => { globalThis.release = resolve; }); globalThis.ran = true; throw new Error("late failure"); });
            pi.registerCommand("emit", { handler: () => { pi.events.emit("test:late"); } });
            pi.registerCommand("release", { handler: async () => { globalThis.release(); await new Promise((resolve) => setTimeout(resolve, 20)); pi.appendEntry("note", globalThis.ran); } });
        };`);
        await rpc.send({ type: "prompt", message: "/emit" });
        await rpc.send({ type: "new_session" });
        await rpc.send({ type: "prompt", message: "/release" });
        expect(notes(await rpc.entries())).toEqual([true]);
        expect(rpc.records.filter(({ type }) => type === "extension_error")).toEqual([]);
        expect(rpc.stderr()).toBe("");
    },
    "removes extension-owned event-bus listeners on reload and dispose": async () => {
        // The counter lives in the session, because a reload loads the module again.
        const rpc = await start(`export default (pi) => {
            pi.events.on("reload:test", () => pi.appendEntry("note", "called"));
            pi.registerCommand("emit", { handler: () => { pi.events.emit("reload:test"); } });
            pi.registerCommand("again", { handler: (args, ctx) => ctx.reload() });
        };`);
        const emit = async () => {
            const before = notes(await rpc.entries()).length;
            await rpc.send({ type: "prompt", message: "/emit" });
            return notes(await rpc.entries()).length - before;
        };
        expect(await emit()).toBe(1);
        for (let round = 0; round < 2; round++) {
            await rpc.send({ type: "prompt", message: "/again" });
            expect(await emit()).toBe(1);
        }
        await rpc.send({ type: "new_session" });
        expect(await emit()).toBe(1);
        expect(rpc.records.filter(({ type }) => type === "extension_error")).toEqual([]);
    },
    "persists message_end assistant replacements to the session manager": async () => {
        const rpc = await start(`export default (pi) => pi.on("message_end", ({ message }) => message.role === "assistant"
            ? { message: { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: 0.123 } } } } : undefined);`);
        await prompt(rpc, "hello");
        const messages = (await rpc.send({ type: "get_messages" })).data?.messages as Array<Entry["message"]>;
        expect(messages.find((message) => message?.role === "assistant")?.usage?.cost.total).toBe(0.123);
        const saved = (await readFile((await rpc.send({ type: "get_state" })).data?.sessionFile ?? "", "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Entry);
        expect(saved.find(({ message }) => message?.role === "assistant")?.message?.usage?.cost.total).toBe(0.123);
    },
    "settles the active response before session replacement": async () => {
        const rpc = await start(blocking, { replies: ["reply", "call:block"], toolArgs: [] });
        const file = async () => (await rpc.send({ type: "get_state" })).data?.sessionFile ?? "";
        await prompt(rpc, "hello");
        const first = await file();
        await rpc.send({ type: "new_session" });
        const outgoing = await file();
        await rpc.send({ type: "prompt", message: "start blocking tool" });
        await rpc.waitFor(({ type }) => type === "tool_execution_update");
        await rpc.send({ type: "switch_session", sessionPath: first });
        expect(await file()).toBe(first);
        const saved = (await readFile(outgoing, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Entry);
        expect(roles(saved)).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
    },
    "does not append the aborted turn to the replacement session": async () => {
        const rpc = await start(blocking, { replies: ["first response", "call:block", "next response"], toolArgs: [], session: "memory" });
        const first = await rpc.promptOnce("first prompt");
        await rpc.send({ type: "prompt", message: "start blocking tool" });
        await rpc.waitFor(({ type }) => type === "tool_execution_update");
        const forked = await rpc.send({ type: "fork", entryId: first });
        expect(forked.data).toEqual({ cancelled: false, text: "first prompt" });
        expect(roles(await rpc.entries())).toEqual(["system"]);
        await prompt(rpc, "next prompt");
        expect(rpc.requests.at(-1)?.body.messages.map(({ role }) => role)).toEqual(["system", "user"]);
    },
    "keeps uppercase header strings as literals during startup migrations": async () => {
        const rpc = await startRpc({ extension: false, models: { apiKey: "CUSTOM_API_KEY", headers: { "X-Fixture": "BEARER" } },
            env: async () => ({ CUSTOM_API_KEY: "env-CUSTOM_API_KEY", BEARER: "env-BEARER" }) });
        await prompt(rpc, "hello");
        const { providers } = JSON.parse(await readFile(join(rpc.agent, "models.json"), "utf8"));
        expect(providers.fixture).toMatchObject({ apiKey: "CUSTOM_API_KEY", headers: { "X-Fixture": "BEARER" } });
        expect(rpc.requests[0]?.headers).toMatchObject({ authorization: "Bearer CUSTOM_API_KEY", "x-fixture": "BEARER" });
    },
    "fails closed for %s when a handler returns an empty result": async (input: string, excludeFromContext: boolean) => {
        const { parts, entries, files, root } = await terminal({
            files: { "own.ts": `import { writeFileSync } from "node:fs"; export default (pi) => pi.on("user_bash", (event) => { writeFileSync("event.json", JSON.stringify(event)); return {}; });` },
            args: ["--extension", "$ROOT/own.ts"],
            steps: [ready, { send: input }, { idle: 0.3 }, { send: "\r" }, { wait: "Invalid user_bash handler result" }],
        });
        expect(JSON.parse(files["event.json"] ?? "")).toEqual({ type: "user_bash", command: "pwd", excludeFromContext, cwd: root });
        expect(entries.filter(({ message }) => message?.role === "bashExecution")).toEqual([]);
        expect(parts.at(-1)).not.toMatch(new RegExp(`^ ?${root}$`, "m"));
    },
    "declares tools tool_search loaded again on resume once their server connects": async () => {
        const { rpc, resume, registered } = await searchedDocs(undefined, [`call:${docsSearch}:${JSON.stringify({ query: "again" })}`, "done"]);
        await resume();
        await registered();
        await prompt(rpc, "use it");
        const messages = (await rpc.send({ type: "get_messages" })).data?.messages as Array<{ role: string; toolName?: string; toolsRemoved?: unknown[]; content: unknown }>;
        expect(messages.find(({ toolName }) => toolName === docsSearch)?.content).toEqual([{ type: "text", text: "again guide" }]);
        expect(messages.filter(({ toolsRemoved }) => (toolsRemoved ?? []).length > 0)).toEqual([]);
    },
    "%s restored tools when an extension sets the loadout before they register": async (_: string, loadout: string[] | undefined, kept: boolean) => {
        const { tools, resume, registered } = await searchedDocs(`export default (pi) => pi.on("session_start", ({ reason }) => {
            if (reason === "resume") pi.setActiveTools(${loadout ? JSON.stringify(loadout) : '[...pi.getActiveTools(), "read"]'});
        });`);
        await resume();
        await registered();
        expect((await tools()).active?.includes(docsSearch)).toBe(kept);
    },
    "keeps restored tools when an extension deactivates only its own tool before they register": async () => {
        const { tools, resume, registered } = await searchedDocs(dropLoader);
        await resume();
        await registered();
        expect((await tools()).active).toContain(docsSearch);
        expect((await tools()).active).not.toContain("loader");
    },
    "keeps tools tool_search loaded after /reload when an extension deactivates only its own tool": async () => {
        const { rpc, tools, starts } = await searchedDocs(dropLoader);
        await rpc.send({ type: "prompt", message: "/again" });
        await vi.waitFor(async () => expect((await tools()).active).toContain(docsSearch));
        expect(await starts()).toEqual(["docs", "docs"]);
        expect((await tools()).active).not.toContain("loader");
    },
    "does not activate restored tools that register after the next prompt starts": async () => {
        const { rpc, tools, resume, registered } = await searchedDocs(undefined, ["done"], 200);
        await resume();
        await prompt(rpc, "go");
        await registered();
        expect((await tools()).active).not.toContain(docsSearch);
    },
    "declares tools tool_search loaded again after /reload": async () => {
        const { rpc, tools, starts } = await searchedDocs(`export default (pi) => { ${reloading} };`);
        await rpc.send({ type: "prompt", message: "/again" });
        await vi.waitFor(async () => expect((await tools()).active).toContain(docsSearch));
        expect(await starts()).toEqual(["docs", "docs"]);
    },
    // Pi's settings bring unavailable models here only if none of them is available.
    "shows and removes an enabled model without a catalog entry": async () => {
        const { raw, files } = await scopedModels(["fixture/unavailable", "fixture/lost"],
            keys("\x1b[B", "\x1b[B", "\r", "\x1b[A", "\x1b[A", "\r", "\x13"));
        expect(stripAnsi(raw)).toContain("fixture/unavailable [unavailable]");
        expect(raw).toContain("\x1b[9mfixture/unavailable\x1b[29m");
        expect(JSON.parse(files["agent/settings.json"] ?? "").enabledModels).toEqual(["fixture/lost", "fixture/demo"]);
    },
    "passes unmatched settings patterns to the selector with one combined resolution": async () => {
        const { raw } = await scopedModels(["fixture/unavailable-one", "fixture/unavailable-two"], []);
        for (const name of ["one", "two"]) expect(stripAnsi(raw)).toContain(`fixture/unavailable-${name} [unavailable]`);
    },
    "opens when only a session-scoped model is unavailable": async () => {
        const { raw } = await terminal({ files: { "agent/settings.json": JSON.stringify({ enabledModels: ["fixture/other"] }), "agent/models.json": fixtureModels("demo", "other") },
            steps: [ready, { write: ["agent/models.json", fixtureModels("demo")] }, ...openScoped] });
        expect(stripAnsi(raw)).toContain("fixture/other [unavailable]");
    },
    "does not clear a partial scope when an enabled model is unavailable": async () => {
        const { parts, files } = await scopedModels(["fixture/unavailable"],
            [...keys("\x1b[B", "\r", "\x1b[B", "\r", "\x1b[1;3A", "\x13", "\x1b"), ...openScoped]);
        expect(JSON.parse(files["agent/settings.json"] ?? "").enabledModels).toEqual(["fixture/unavailable", "fixture/other", "fixture/demo"]);
        // The session's scope has only the available ones, in the new order.
        expect(parts.at(-1)?.replace(/\s+/g, " ")).toContain("✓ other [fixture] ✓ demo [fixture] third [fixture]");
    },
    "renders startup diagnostics inside the transcript": async () => {
        const { parts } = await terminal({ files: { "agent/settings.json": "{ malformed" }, steps: [{ wait: "Warning: Invalid settings file" }, { idle: 0.3 }] });
        const [shown = ""] = parts;
        expect(shown.indexOf("Warning: Invalid settings file")).toBeGreaterThan(shown.indexOf("Press ctrl+o"));
    },
    "renders loaded resources before restored messages without stale entries": async () => {
        const session = [{ type: "session", version: 3, id: "test-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "$ROOT" },
            { type: "message", id: "00000001", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "restored message", timestamp: 1 } }];
        const { parts } = await terminal({ files: { "AGENTS.md": "Be brief.", "s.jsonl": `${session.map((entry) => JSON.stringify(entry)).join("\n")}\n` },
            args: ["--session", "$ROOT/s.jsonl", "--verbose"], steps: [{ wait: "restored message" }, { idle: 0.3 }] });
        const [shown = ""] = parts;
        expect(shown.indexOf("[Context]")).toBeGreaterThan(-1);
        expect(shown.indexOf("[Context]")).toBeLessThan(shown.indexOf("restored message"));
    },
    "subscribes before replacement session_start handlers send user messages": async () => {
        const { parts, entries } = await terminal({
            files: { "own.ts": `export default (pi) => pi.on("session_start", ({ reason }) => { if (reason === "new") pi.sendUserMessage("user from start"); });` },
            args: ["--extension", "$ROOT/own.ts"], steps: [ready, { send: "/new" }, { idle: 0.3 }, { send: "\r" }, { wait: "fixture reply" }, { idle: 0.3 }],
        });
        const shown = parts.at(-1) ?? "";
        expect(shown.indexOf("user from start")).toBeGreaterThan(-1);
        expect(shown.indexOf("user from start")).toBeLessThan(shown.indexOf("fixture reply"));
        expect(roles(entries)).toEqual(["system", "user", "assistant"]);
    },
    "refreshes hideThinkingBlock before rebuilding chat during reload": async () => {
        const session = [{ type: "session", version: 3, id: "test-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "$ROOT" },
            { type: "message", id: "00000001", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "question", timestamp: 1 } },
            { type: "message", id: "00000002", parentId: "00000001", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", api: "openai-completions", provider: "fixture", model: "demo",
                stopReason: "stop", timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                content: [{ type: "thinking", thinking: "secret thought" }, { type: "text", text: "answer" }] } }];
        const { parts } = await terminal({ files: { "s.jsonl": `${session.map((entry) => JSON.stringify(entry)).join("\n")}\n` }, args: ["--session", "$ROOT/s.jsonl"],
            steps: [{ wait: "secret thought" }, { idle: 0.3 }, { write: ["agent/settings.json", '{"hideThinkingBlock":true}'] }, { send: "/reload" }, { idle: 0.3 }, { send: "\r" }, { wait: "Reloaded" }, { idle: 0.3 }] });
        expect(parts.at(-1)).toContain("Thinking...");
        expect(parts.at(-1)).not.toContain("secret thought");
    },
    "keeps the reload blocker focused until async reload completes": async () => {
        // What is typed while the extension still starts must not reach the prompt before the reload has ended.
        const { parts, files } = await terminal({
            files: { "own.ts": `import { existsSync, writeFileSync } from "node:fs"; export default (pi) => pi.on("session_start", async ({ reason }, ctx) => {
                if (reason !== "reload") return;
                writeFileSync("waiting", "");
                while (!existsSync("finish")) await new Promise((resolve) => setTimeout(resolve, 10));
                writeFileSync("text", ctx.ui.getEditorText());
            });` },
            args: ["--extension", "$ROOT/own.ts"],
            steps: [ready, { send: "/reload" }, { idle: 0.3 }, { send: "\r" }, { file: "waiting" }, { send: "blocked" }, { idle: 0.3 }, { write: ["finish", ""] },
                { file: "text" }, { wait: "Reloaded" }, { idle: 0.3 }, { send: "typed after" }, { wait: "typed after" }],
        });
        expect(files.text).toBe("");
        expect(parts.join("")).not.toContain("blocked");
    },
};
