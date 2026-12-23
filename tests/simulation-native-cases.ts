// What cases check that reach into Pi's own objects, done with the native release: the same extension code runs in it,
// and what it notes in the session or shows in the terminal is compared. `simulation-native-cases.mjs` puts these in
// place of the bodies of the cases with the same names.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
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

/** A PNG of 200 by 100 pixels. */
function picture() {
    const chunk = (name: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(name), data]);
        const ends = Buffer.alloc(8);
        ends.writeUInt32BE(data.length, 0);
        ends.writeUInt32BE(crc32(body), 4);
        return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
    };
    const header = Buffer.from([0, 0, 0, 200, 0, 0, 0, 100, 8, 2, 0, 0, 0]);
    const rows = Buffer.alloc(601 * 100, 90);
    for (let row = 0; row < 100; row++) rows[row * 601] = 0;
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/** Models of which `strict` takes only small images. */
const picky = { models: [{ id: "demo", input: ["text", "image"] }, { id: "strict", input: ["text", "image"],
    inputLimits: { images: { resize: { maxWidth: 50, maxHeight: 1000, maxBytes: 500000, jpegQuality: 70 } } } }] };
const smaller = "[Image: original 200x100, displayed at 50x25. Multiply coordinates by 4.00 to map to original image.]";

const run = promisify(execFile);

/** The release in a terminal, which types what the steps say. */
async function terminal(spec: { bare?: boolean; files?: Record<string, string>; args?: string[]; env?: Record<string, string | null>; steps: Array<Record<string, unknown>> }) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native interactive fixture unavailable");
    const fixture = fileURLToPath(new URL("simulation-terminal.py", import.meta.url));
    const { stdout } = await run("python3", [fixture, binary, JSON.stringify(spec)], { timeout: 25000 });
    state.sessions.push({ operations: 1, replies: new Set(["interactive.run"]) });
    return JSON.parse(stdout) as { raw: string; parts: string[]; entries: Entry[]; files: Record<string, string>; root: string; code: number | null };
}

/** A server of model lists in place of pi.dev. `answer` hears of each request, by its number. */
async function modelLists<T>(answer: (response: ServerResponse, count: number, request: IncomingMessage) => void, use: (env: Record<string, string | null>, seen: { requests: number; abortedAt: number }) => Promise<T>) {
    const seen = { requests: 0, abortedAt: 0 };
    const server = createServer((request, response) => {
        seen.requests++;
        response.on("close", () => { if (!response.writableFinished) seen.abortedAt = Date.now(); });
        answer(response, seen.requests, request);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        return await use({ PI_OFFLINE: null, OPENAI_API_KEY: "key", PI_RATTLE_CATALOG_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, seen);
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

const refreshedList = (response: ServerResponse) => {
    response.writeHead(200, { "last-modified": "Fri, 01 Jan 2100 10:20:30 GMT" });
    response.end(JSON.stringify([{ id: "refreshed", name: "Refreshed", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }]));
};
/** Refuses the refresh of the start, after which the list is still to be loaded, and leaves later ones open. */
const laterStalls = (response: ServerResponse, count: number) => {
    if (count === 1) response.writeHead(400).end();
};

/** What a gateway like Radius says that it offers. */
const offered = (response: ServerResponse, ids: string[]) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", models: ids.map((id) => ({ id, name: id, reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 })) }));
};
/** Stores a key for Radius. The default model of its first list is one that the gateway does not offer. */
const signIn = [{ send: "/login radius\r" }, { wait: "Sign in with an API key" }, { idle: 0.2 }, { send: "\u001b[B\r" }, { wait: "Enter Radius API key" }, { idle: 0.2 }, { send: "secret\r" }];
const onlyOther = { "agent/models-store.json": JSON.stringify({ radius: { checkedAt: 1, source: "https://radius.pi.dev", models: [] } }) };
/** Signs in without a model, and lets the gateway answer with these a moment later. */
const firstSignIn = (ids: string[], steps: Array<Record<string, unknown>>) => modelLists((response) => { setTimeout(() => offered(response, ids), 1000); }, (env) =>
    terminal({ bare: true, env: { ...env, OPENAI_API_KEY: null }, files: onlyOther, steps: [{ wait: "No models available" }, { idle: 1 }, ...signIn, { wait: "Refreshing model catalog…" }, ...steps] }));

/** An account at Radius with a token that has to be renewed, and the server that does it once `release` is called. */
async function rotating(use: (login: { env: Record<string, string | null>; file: string; release: () => void; renewals: () => number; requests: string[] }) => Promise<void>, config?: (response: ServerResponse) => void) {
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let renewals = 0;
    const requests: string[] = [];
    await modelLists((response, _count, request) => {
        requests.push(`${request.url} ${request.headers.authorization ?? ""}`.trim());
        if (request.url === "/radius/v1/oauth/token") {
            renewals++;
            void released.then(() => {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }));
            });
        } else if (request.url === "/v1/messages") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
            response.end([{ type: "start" }, { type: "text_start", contentIndex: 0 }, { type: "text_end", contentIndex: 0, content: "from radius" }, { type: "done", reason: "stop", usage }]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
        } else if (config) config(response);
        else offered(response, ["first"]);
    }, (env) => use({ env: { ...env, OPENAI_API_KEY: null }, file: JSON.stringify({ radius: { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1 } }), release, renewals: () => renewals, requests }));
}
const renewed = (files: Record<string, string>) => expect(JSON.parse(files["agent/auth.json"]!).radius).toMatchObject({ access: "new-access", refresh: "new-refresh" });
const untouched = (files: Record<string, string>) => expect(JSON.parse(files["agent/auth.json"]!).radius).toMatchObject({ refresh: "old-refresh" });
const quit = { send: "/quit\r" };
const anew = [{ send: "/new\r" }, { wait: "New session started" }, { idle: 0.3 }];
const lock = (held: boolean) => ({ directory: ["agent/auth.json.lock", held] });

/** The text of a session file with one reply. */
const savedSession = (content: unknown[]) => [
    { type: "session", version: 3, id: "test-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "$ROOT" },
    { type: "message", id: "00000001", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "question", timestamp: 1 } },
    { type: "message", id: "00000002", parentId: "00000001", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", api: "openai-completions", provider: "fixture", model: "demo",
        stopReason: "stop", timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content } },
].map((entry) => `${JSON.stringify(entry)}\n`).join("");
const thoughtful = savedSession([{ type: "thinking", thinking: "secret thought" }, { type: "text", text: "answer" }]);

/** Hands a task to an agent of the project with Pi's own subagent example, and refuses if the user is asked. */
async function delegated(trust: string) {
    const rpc = await startRpc({ toolArgs: [trust], async extension(root) {
        await mkdir(join(root, ".pi/agents"), { recursive: true });
        await writeFile(join(root, ".pi/agents/project-agent.md"), "---\nname: project-agent\ndescription: Project test agent\n---\n\nHandle the delegated task.\n");
        return fileURLToPath(new URL("../../examples/extensions/subagent/index.ts", import.meta.url));
    }, replies: [`call:subagent:${JSON.stringify({ agent: "project-agent", task: "Test project trust", agentScope: "project", cwd: "missing-cwd" })}`, "done"] });
    const questions = () => rpc.records.filter((record) => record.type === "extension_ui_request" && (record as { method?: string }).method === "confirm");
    await rpc.send({ type: "prompt", message: "Delegate this task" });
    await rpc.waitFor(({ type }) => type === "agent_settled" || questions().length > 0);
    for (const { id } of questions()) rpc.answer({ id, confirmed: false });
    await rpc.waitFor(({ type }) => type === "agent_settled");
    const result = (await rpc.entries()).find(({ message }) => message?.role === "toolResult")?.message as { content: Array<{ text?: string }> } | undefined;
    return { asked: questions().length, result: result?.content.map(({ text }) => text).join("") ?? "" };
}

const noParameters = `parameters: { type: "object", properties: {} }`;

/** An MCP server with one tool, which notes each start. */
const docsServer = `import { appendFileSync, readFileSync } from "node:fs";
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

/** A session with MCP servers from mcp.json and from extensions, which are all the same fixture server. */
const pluginServer = (name: string, config = "") => `{ command: ${JSON.stringify(process.execPath)}, args: ["docs.mjs"], env: { NAME: ${JSON.stringify(name)} } ${config} }`;
async function registered(sources: string[], options: { configured?: object; toolArgs?: string[]; replies?: string[] } = {}) {
    return startRpc({ toolArgs: options.toolArgs ?? [], replies: options.replies, async extension(root) {
        await writeFile(join(root, "docs.mjs"), docsServer.replace('"docs "', '(process.env.NAME ?? "docs") + " "'));
        if (options.configured) await writeFile(join(root, "agent/mcp.json"), JSON.stringify({ mcpServers: options.configured }));
        await mkdir(join(root, "agent/extensions"));
        for (const [index, source] of sources.entries()) await writeFile(join(root, `agent/extensions/${index}.ts`), source);
        return "";
    } });
}
const started = async (rpc: { root: string }) => (await readFile(join(rpc.root, "starts"), "utf8")).trim().split(" ");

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

const requestTools = ({ body }: { body: unknown }) => ((body as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((tool) => tool.function.name);
const requestPrompt = ({ body }: { body: unknown }) => {
    const { content } = (body as { messages: Array<{ content: string | Array<{ text: string }> }> }).messages[0] ?? { content: "" };
    return typeof content === "string" ? content : content.map(({ text }) => text).join("");
};
const own = { toolArgs: ["--no-builtin-tools"] };

const orchestrator = `export default (pi) => {
    pi.registerTool({ name: "echo", label: "echo", description: "Echo text.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        execute: async (id, { text }) => ({ content: [{ type: "text", text: "echo: " + text }], details: {} }) });
    pi.registerTool({ name: "helper", label: "helper", description: "Only reachable from other tools.", ${noParameters}, exposure: "codemode",
        execute: async () => ({ content: [{ type: "text", text: "helped" }], details: {} }) });
    pi.registerTool({ name: "run_tools", label: "run_tools", description: "Runs tools.", ${noParameters}, exposure: "model-only",
        prepareLoadout: (loadout) => ({
            descriptions: { run_tools: "Runs tools: " + loadout.callable.map((tool) => tool.name).join(", "), echo: "Echo text (also callable from run_tools)." },
            hiddenDeclarations: ["echo"],
        }),
        execute: async (id, params, signal, onUpdate, ctx) => {
            const outcomes = [await ctx.executeTool("helper", {}), await ctx.executeTool("echo", { text: "hi" }), await ctx.executeTool("run_tools", {})];
            return { content: [{ type: "text", text: outcomes.map(({ result }) => result.content[0].text).join(" | ") }], details: {} };
        } });
};`;

/** What the tools answered in a session. */
type ToolMessage = { role: string; toolCallId: string; content: Array<{ text: string }>; nestedCalls?: { calls: Array<{ id: string; name: string; status: string }>; complete: boolean } };
const answers = (entries: Entry[]) => entries.flatMap(({ message }) => (message?.role === "toolResult" ? [message as unknown as ToolMessage] : []));

const switching = `
    pi.registerTool({ name: "switch_tools", label: "Switch Tools", description: "Switch the active extension tool set", promptSnippet: "Switch to the next extension tool", ${noParameters},
        execute: async () => { pi.setActiveTools(["after_switch"]); return { content: [{ type: "text", text: "switched" }], details: {} }; } });
    pi.registerTool({ name: "after_switch", label: "After Switch", description: "Tool that should be available after switching", promptSnippet: "Run after the active tool set changes", ${noParameters},
        execute: async () => ({ content: [{ type: "text", text: "after" }], details: {} }) });
    pi.on("session_start", () => pi.setActiveTools(["switch_tools"]));`;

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
    "renders replacement session state before session_start handlers can notify": async () => {
        const { parts } = await terminal({
            files: { "s.jsonl": thoughtful, "own.ts": `export default (pi) => {
                pi.on("session_start", ({ reason }, ctx) => { if (reason === "resume") ctx.ui.notify("Hello Error", "error"); });
                pi.registerCommand("switch", { handler: (args, ctx) => ctx.switchSession(ctx.cwd + "/s.jsonl") });
            };` },
            args: ["--extension", "$ROOT/own.ts"], steps: [ready, { send: "/switch" }, { idle: 0.3 }, { send: "\r" }, { wait: "Hello Error" }, { idle: 0.3 }],
        });
        const shown = parts.at(-1) ?? "";
        expect(shown.indexOf("secret thought")).toBeGreaterThan(-1);
        expect(shown.indexOf("secret thought")).toBeLessThan(shown.indexOf("Error: Hello Error"));
    },
    "subscribes before replacement session_start handlers send messages": async () => {
        const extension = `export default (pi) => pi.on("session_start", ({ reason }) => { if (reason === "new") pi.sendMessage({ customType: "session-start", content: "custom from start", display: true }); });`;
        const { parts } = await terminal({ files: { "own.ts": extension }, args: ["--extension", "$ROOT/own.ts"],
            steps: [ready, { send: "/new" }, { idle: 0.3 }, { send: "\r" }, { wait: "New session started" }, { idle: 0.3 }] });
        expect(parts.at(-1)).toContain("custom from start");
        const rpc = await start(extension, own);
        await rpc.send({ type: "new_session" });
        const messages = rpc.records.filter(({ type }) => type === "message_start" || type === "message_end") as unknown as Array<{ type: string; message: { role: string; content: unknown } }>;
        expect(messages.map(({ type, message }) => `${type}:${message.role}:${message.content}`)).toEqual(["message_start:custom:custom from start", "message_end:custom:custom from start"]);
    },
    "runs the reload render hook before reload session_start handlers can notify": async () => {
        const { parts, files } = await terminal({
            files: { "s.jsonl": thoughtful, "own.ts": `import { appendFileSync } from "node:fs"; export default (pi) => pi.on("session_start", ({ reason }, ctx) => {
                appendFileSync("starts", reason + " ");
                ctx.ui.notify("notify:" + reason, "error");
            });` },
            args: ["--session", "$ROOT/s.jsonl", "--extension", "$ROOT/own.ts"],
            steps: [{ wait: "notify:startup" }, { idle: 0.3 }, { write: ["agent/settings.json", '{"hideThinkingBlock":true}'] }, { send: "/reload" }, { idle: 0.3 }, { send: "\r" }, { wait: "notify:reload" }, { idle: 0.3 }],
        });
        const shown = parts.at(-1) ?? "";
        expect(shown.indexOf("Thinking...")).toBeGreaterThan(-1);
        expect(shown.indexOf("Thinking...")).toBeLessThan(shown.indexOf("notify:reload"));
        expect(files.starts).toBe("startup reload ");
    },
    "renders calls to MCP tools that are not registered": async () => {
        const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { query: "pi" } });
        const { parts } = await terminal({ files: { "s.jsonl": savedSession([call("call-1", "mcp__my_docs__search"), call("call-2", "not_mcp")]) },
            args: ["--session", "$ROOT/s.jsonl"], steps: [{ wait: "not_mcp" }, { idle: 0.3 }] });
        expect(parts[0]).toContain('my_docs/search query="pi"');
        expect(parts[0]).not.toContain('not_mcp query="pi"');
    },
    "skips per-call confirmation for trusted projects": async () => {
        const { asked, result } = await delegated("--approve");
        expect(asked).toBe(0);
        expect(result).not.toContain("Canceled:");
        expect(result).not.toBe("");
    },
    // Pi's case makes Node's watcher report an error. Here the files that are watched go away, which no read of them survives.
    "process should survive an error event on the theme FSWatcher": async () => {
        const dark = JSON.parse(await readFile(new URL("../../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"));
        const theme = { ...dark, name: "custom-test", colors: { ...dark.colors, dim: "#0a141e" } };
        const said = "\u001b[38;2;10;20;30m";
        const { raw, parts, code } = await terminal({ env: { COLORTERM: "truecolor" }, files: { "agent/themes/custom-test.json": JSON.stringify(theme), "agent/settings.json": JSON.stringify({ theme: "custom-test" }) },
            steps: [{ wait: "demo" }, { idle: 0.5 }, { remove: "agent/themes/custom-test.json" }, { idle: 1.2 }, { directory: ["agent/themes", false] }, { idle: 1.2 }, { write: ["agent/themes", ""] }, { idle: 1.2 },
                { running: true }, { send: "hello\r" }, { wait: "fixture reply" }, { idle: 0.5 }, { send: "/quit\r" }, { exit: true }] });
        expect(code).toBe(0);
        expect(parts[0]).not.toContain("Error:");
        // The footer after the answer still has the color that was read last.
        expect(raw).toContain(`${said}1.0%/128k`);
    },
    "keeps confirmation for untrusted interactive projects": async () => {
        const { asked, result } = await delegated("--no-approve");
        expect(asked).toBe(1);
        expect(result).toContain("Canceled: project-local agents not approved.");
    },
    "refreshes hideThinkingBlock before rebuilding chat during reload": async () => {
        const { parts } = await terminal({ files: { "s.jsonl": thoughtful }, args: ["--session", "$ROOT/s.jsonl"],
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
    "supports tools that call other tools under any name through the extension API": async () => {
        const rpc = await start([orchestrator, `export default (pi) => pi.on("tool_call", (event) => { pi.appendEntry("note", event.toolName + ":" + (event.parentToolCallId ?? "top")); });`],
            { ...own, replies: ["call:run_tools", "done"] });
        expect((await rpc.send({ type: "get_tools" })).data?.active).toEqual(["echo", "run_tools"]);
        await prompt(rpc, "go");
        // echo stays active, but its declaration is left out of requests.
        const [first] = rpc.requests;
        expect(requestTools(first)).toEqual(["run_tools"]);
        expect(JSON.stringify(first.body)).toContain("Runs tools: echo, helper");
        const entries = await rpc.entries();
        const declared = entries.flatMap(({ message }) => (message as { toolsAdded?: Array<{ name: string; description: string }> } | undefined)?.toolsAdded ?? []);
        expect(declared.find(({ name }) => name === "echo")?.description).toBe("Echo text (also callable from run_tools).");
        const [result] = answers(entries);
        expect(result.content).toEqual([{ type: "text", text: "helped | echo: hi | Tool run_tools not found" }]);
        const parent = result.toolCallId;
        expect(notes(entries)).toEqual(["run_tools:top", `helper:${parent}`, `echo:${parent}`]);
        expect(result.nestedCalls?.calls.map(({ id, name, status }) => [id, name, status])).toEqual([
            [`${parent}/1`, "helper", "ok"], [`${parent}/2`, "echo", "ok"], [`${parent}/3`, "run_tools", "error"]]);
    },
    "answers the model's direct call of a tool it does not have with an active tool's directCallError": async () => {
        const called = ["helper", "nope", "boom", "ghost", "guide"];
        const rpc = await start([orchestrator, `export default (pi) => pi.registerTool({ name: "guide", label: "guide", description: "Says where tools are.", ${noParameters}, exposure: "model-only",
            directCallError: (name, loadout) => {
                if (name === "boom") throw new Error("guide failed");
                if (name === "ghost") return "ghost is elsewhere";
                return loadout.callable.some((tool) => tool.name === name) ? "Call " + name + " through run_tools" : undefined;
            },
            execute: async (id, params, signal, onUpdate, ctx) => ({ content: (await ctx.executeTool("ghost", {})).result.content, details: {} }) });`],
        { ...own, replies: called.flatMap((name) => [`call:${name}`, "done"]) });
        for (const _ of called) await prompt(rpc, "go");
        expect(answers(await rpc.entries()).map(({ content }) => content[0]?.text)).toEqual([
            "Call helper through run_tools", "Tool nope not found",
            // A throw is reported, and the call gets the loop's text.
            "Tool boom not found", "ghost is elsewhere",
            // Calls tools make keep the loop's text: the hook answers only the model.
            "Tool ghost not found"]);
        expect(rpc.records.filter(({ type }) => type === "extension_error").map(({ event, error }) => `${event}: ${error}`)).toEqual(["direct_call_error: guide failed"]);
    },
    "registers codemode and tool_search inactive until they are named": async () => {
        const plain = await start([], { toolArgs: [] });
        const tools = (await plain.send({ type: "get_tools" })).data;
        expect(tools?.all).toEqual(expect.arrayContaining(["codemode", "tool_search"]));
        expect(tools?.active).toEqual(["read", "bash", "edit", "write"]);
        const allowed = await start([], { toolArgs: ["--tools", "read,codemode"] });
        expect((await allowed.send({ type: "get_tools" })).data?.active).toEqual(["read", "codemode"]);
        const initial = await start([], { toolArgs: [], settings: { defaultTools: ["tool_search"] } });
        expect((await initial.send({ type: "get_tools" })).data?.active).toEqual(["tool_search"]);
    },
    "applies pi.setActiveTools before the next provider request in the same run": async () => {
        const rpc = await start(`export default (pi) => { ${switching} };`, { ...own, replies: ["call:switch_tools", "done"] });
        expect((await rpc.send({ type: "get_tools" })).data?.active).toEqual(["switch_tools"]);
        await prompt(rpc, "start");
        expect((await rpc.send({ type: "get_tools" })).data?.active).toEqual(["after_switch"]);
        expect(rpc.requests.map(requestTools)).toEqual([["switch_tools"], ["after_switch"]]);
    },
    "reports the refreshed system prompt during the run": async () => {
        const rpc = await start(`export default (pi) => { ${switching}
            pi.on("before_provider_request", (event, ctx) => { pi.appendEntry("note", ctx.getSystemPrompt()); }); };`, { ...own, replies: ["call:switch_tools", "done"] });
        await prompt(rpc, "start");
        const [first, second] = notes(await rpc.entries());
        expect(rpc.requests).toHaveLength(2);
        expect(first).toContain("- switch_tools: Switch to the next extension tool");
        expect(second).toContain("- after_switch: Run after the active tool set changes");
        expect(second).not.toContain("- switch_tools:");
        // The wire keeps the prompt of the run's start and appends what changed.
        expect(requestPrompt(rpc.requests[0])).toBe(first);
        expect(JSON.stringify(rpc.requests[1].body)).toContain("- after_switch: Run after the active tool set changes");
    },
    "preserves before_agent_start system prompt overrides when tools change mid-run": async () => {
        const rpc = await start(`export default (pi) => { pi.on("before_agent_start", async (event) => ({ systemPrompt: event.systemPrompt + "\\n\\nkeep this run override" })); ${switching} };`,
            { ...own, replies: ["call:switch_tools", "done"] });
        await prompt(rpc, "start");
        expect(rpc.requests.map(requestTools)).toEqual([["switch_tools"], ["after_switch"]]);
        for (const request of rpc.requests) expect(requestPrompt(request)).toContain("keep this run override");
    },
    "still reloads and replaces the runner when idle": async () => {
        const rpc = await start(`import { appendFileSync } from "node:fs";
        export default (pi) => {
            pi.on("session_shutdown", () => appendFileSync("events", "shutdown "));
            pi.on("session_start", ({ reason }) => appendFileSync("events", reason + " "));
            pi.registerCommand("again", { handler: async (args, ctx) => {
                await ctx.reload();
                try { pi.getActiveTools(); } catch (error) { appendFileSync("events", /stale/.test(error.message) ? "stale" : error.message); }
            } });
        };`);
        await rpc.send({ type: "prompt", message: "/again" });
        await rpc.send({ type: "get_state" });
        expect(await readFile(join(rpc.root, "events"), "utf8")).toBe("startup shutdown reload stale");
    },
    "ends the turn as aborted when auth setup sees an already-aborted signal": async () => {
        const rpc = await start(blocking, { ...own, replies: ["call:block"] });
        await rpc.send({ type: "prompt", message: "run the blocking tool" });
        await rpc.waitFor(({ type }) => type === "tool_execution_update");
        await rpc.send({ type: "abort" });
        await rpc.waitFor(({ type }) => type === "agent_settled");
        expect(rpc.records.find(({ type }) => type === "tool_execution_end")).toMatchObject({ result: { content: [{ text: "tool aborted" }] } });
        const last = (await rpc.entries()).filter(({ message }) => message?.role === "assistant").at(-1)?.message as { stopReason?: string } | undefined;
        expect(last?.stopReason).toBe("aborted");
        expect(rpc.requests).toHaveLength(1);
    },
    "allows extension commands to inspect live system prompt options": async () => {
        const rpc = await start(`const seen = [];
        export default (pi) => pi.registerCommand("inspect-options", { description: "Inspect system prompt options", handler: async (args, ctx) => {
            const options = ctx.getSystemPromptOptions();
            seen.push(options);
            options.selectedTools?.push("mutated_tool");
            pi.appendEntry("note", { same: seen[0] === options, cwd: options.cwd, tools: options.selectedTools });
        } });`, { toolArgs: [] });
        for (let call = 0; call < 2; call++) await rpc.send({ type: "prompt", message: "/inspect-options" });
        const seen = notes(await rpc.entries()) as Array<{ same: boolean; cwd: string; tools: string[] }>;
        expect(seen).toHaveLength(2);
        expect(seen[1]?.same).toBe(true);
        expect(seen[0]?.cwd).toBe(rpc.root);
        expect(seen[0]?.tools).toContain("read");
        expect(seen[1]?.tools.filter((name) => name === "mutated_tool")).toHaveLength(2);
    },
    "allows before_agent_start handlers to inject custom messages and modify the system prompt": async () => {
        const rpc = await start(`export default (pi) => pi.on("before_agent_start", async (event) => ({
            message: { customType: "before-start", content: "injected", display: true, details: { injected: true } },
            systemPrompt: event.systemPrompt + "\\n\\nextra instructions",
        }));`);
        await prompt(rpc, "hello");
        expect(requestPrompt(rpc.requests[0])).toContain("extra instructions");
        const { messages } = rpc.requests[0].body as { messages: Array<{ role: string }> };
        expect(messages.some((message) => message.role === "user" && JSON.stringify(message).includes('"injected"'))).toBe(true);
        const shown = (await rpc.send({ type: "get_messages" })).data?.messages as Array<{ role: string; customType?: string }>;
        expect(shown.some(({ role, customType }) => role === "custom" && customType === "before-start")).toBe(true);
    },
    "bindExtensions emits session_start and reload emits session_shutdown then session_start": async () => {
        const rpc = await start(`import { appendFileSync } from "node:fs";
        export default (pi) => {
            pi.on("session_start", async ({ reason }) => appendFileSync("events", "start:" + reason + " "));
            pi.on("session_shutdown", async ({ reason }) => appendFileSync("events", "shutdown:" + reason + " "));
            pi.registerCommand("again", { handler: (args, ctx) => ctx.reload() });
        };`);
        await rpc.send({ type: "prompt", message: "/again" });
        await rpc.send({ type: "get_state" });
        expect(await readFile(join(rpc.root, "events"), "utf8")).toBe("start:startup shutdown:reload start:reload ");
    },
    "clears branch summary state when session_before_tree cancels navigation": async () => {
        const rpc = await start(`export default (pi) => {
            pi.on("session_before_tree", () => ({ cancel: true }));
            pi.registerCommand("back", { handler: async (args, ctx) => {
                const before = ctx.sessionManager.getLeafId();
                const target = ctx.sessionManager.getEntries().find(({ message }) => message?.role === "user").id;
                const result = await ctx.navigateTree(target, { summarize: false });
                globalThis.seen = [result, ctx.sessionManager.getLeafId() === before, ctx.isIdle()];
            } });
            pi.registerCommand("seen", { handler: () => { pi.appendEntry("note", globalThis.seen); } });
        };`);
        await prompt(rpc, "first");
        await prompt(rpc, "second");
        await rpc.send({ type: "prompt", message: "/back" });
        expect((await rpc.send({ type: "get_state" })).data).toMatchObject({ isCompacting: false });
        await rpc.send({ type: "prompt", message: "/seen" });
        expect(notes(await rpc.entries())).toEqual([[{ cancelled: true }, true, true]]);
    },
    "defers runs started by agent_settled handlers until every settled handler completes": async () => {
        const rpc = await start(`import { appendFileSync } from "node:fs";
        const note = (text) => appendFileSync("events", text + " ");
        let triggered = false;
        export default (pi) => {
            pi.on("agent_start", () => note("start"));
            pi.on("agent_settled", (event, ctx) => {
                note("settled-first:" + ctx.isIdle());
                if (triggered) return;
                triggered = true;
                pi.sendMessage({ customType: "settled-trigger", content: "start later", display: false }, { triggerTurn: true });
            });
            pi.on("agent_settled", (event, ctx) => note("settled-second:" + ctx.isIdle()));
        };`, { replies: ["first", "second"] });
        await rpc.send({ type: "prompt", message: "start" });
        const round = "start settled-first:true settled-second:true ";
        await vi.waitFor(async () => expect(await readFile(join(rpc.root, "events"), "utf8")).toBe(round + round), { timeout: 3000 });
    },
    "connects servers registered while extensions load": async () => {
        const rpc = await registered([`export default (pi) => { pi.registerMcpServer("plugin", ${pluginServer("plugin", ', exposure: "direct"')}); pi.registerCommand("list", { handler: () => { pi.appendEntry("note", pi.getMcpServers().map(({ name, extensionPath }) => [name, extensionPath])); } }); };`]);
        await prompt(rpc, "start");
        expect(await started(rpc)).toEqual(["plugin"]);
        expect((await rpc.send({ type: "get_tools" })).data?.active).toContain("mcp__plugin__search");
        expect(requestTools(rpc.requests[0])).toContain("mcp__plugin__search");
        await rpc.send({ type: "prompt", message: "/list" });
        expect(notes(await rpc.entries())).toEqual([[["plugin", join(rpc.agent, "extensions/0.ts")]]]);
    },
    "connects and disconnects servers registered during the session": async () => {
        const rpc = await registered([`export default (pi) => {
            pi.registerCommand("connect", { handler: () => { pi.registerMcpServer("late", ${pluginServer("late")}); } });
            pi.registerCommand("disconnect", { handler: () => { pi.unregisterMcpServer("late"); } });
            pi.on("mcp_servers_change", ({ servers }) => { pi.appendEntry("note", servers.map(({ name }) => name)); });
        };`]);
        const tools = async () => (await rpc.send({ type: "get_tools" })).data ?? {};
        expect((await tools()).active).not.toContain("codemode");
        await rpc.send({ type: "prompt", message: "/connect" });
        await vi.waitFor(async () => expect((await tools()).all).toContain("mcp__late__search"), { timeout: 3000 });
        expect(await started(rpc)).toEqual(["late"]);
        // Codemode-exposed tools need the codemode tool, which is activated for them.
        expect((await tools()).active).toContain("codemode");
        await rpc.send({ type: "prompt", message: "/disconnect" });
        expect((await tools()).all).not.toContain("mcp__late__search");
        expect(notes(await rpc.entries())).toEqual([["late"], []]);
    },
    "prefers the mcp.json server over a registered %s": async (name: string) => {
        const rpc = await registered([`export default (pi) => { pi.registerMcpServer(${JSON.stringify(name)}, ${pluginServer("plugin")}); };`],
            { configured: { "my-docs": { command: process.execPath, args: ["docs.mjs"], env: { NAME: "configured" } } } });
        await vi.waitFor(async () => expect((await rpc.send({ type: "get_tools" })).data?.all).toContain("mcp__my_docs__search"), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(await started(rpc)).toEqual(["configured"]);
    },
    "rejects names another extension registered": async () => {
        const server = (host: string) => `{ url: "http://${host}.invalid", enabled: false }`;
        const rpc = await registered([`export default (pi) => {
            pi.registerMcpServer("taken", ${server("x")});
            // Registering again replaces the extension's own registration.
            pi.registerMcpServer("taken", ${server("y")});
            pi.registerMcpServer("my-server", ${server("x")});
        };`, `export default (pi) => {
            const errors = [];
            for (const name of ["taken", "my_server"]) try { pi.registerMcpServer(name, ${server("z")}); } catch (error) { errors.push(String(error)); }
            pi.on("session_start", () => pi.appendEntry("note", errors));
        };`]);
        expect(notes(await rpc.entries())).toEqual([[expect.stringMatching(/MCP server "taken" is already registered by extension/),
            // Names that differ only in - and _ share a namespace (#10239).
            'Error: MCP server "my_server" conflicts with registered server "my-server"']]);
    },
    "reports registered servers when no extension connects them": async () => {
        const rpc = await registered([`export default (pi) => pi.registerMcpServer("orphan", { url: "http://orphan.invalid" });`], { toolArgs: ["--no-mcp"] });
        expect(rpc.records.filter(({ type }) => type === "extension_error").map(({ error }) => error))
            .toEqual([expect.stringContaining('MCP server "orphan" is registered, but no loaded extension')]);
    },
    "activates another extension's codemode tool when it reaches other tools": async () => {
        const rpc = await registered([`export default (pi) => pi.registerTool({ name: "codemode", label: "codemode", description: "Another extension's codemode tool.", ${noParameters},
            defaultActive: false, reachesTools: () => "all", execute: async () => ({ content: [] }) });`],
            { configured: { docs: { command: process.execPath, args: ["docs.mjs"] } }, toolArgs: ["--no-builtin-tools"] });
        await vi.waitFor(async () => expect((await rpc.send({ type: "get_tools" })).data?.active).toEqual(["codemode"]), { timeout: 3000 });
        await prompt(rpc, "start");
        expect(requestTools(rpc.requests[0])).toEqual(["codemode"]);
    },
    "does not activate another extension's tool named codemode": async () => {
        const rpc = await registered([`export default (pi) => pi.registerTool({ name: "codemode", label: "codemode", description: "Another extension's codemode tool.", ${noParameters},
            defaultActive: false, execute: async () => ({ content: [] }) });`],
            { configured: { docs: { command: process.execPath, args: ["docs.mjs"] } }, toolArgs: ["--no-builtin-tools"] });
        await vi.waitFor(async () => expect((await rpc.send({ type: "get_tools" })).data?.all).toContain("mcp__docs__search"), { timeout: 3000 });
        await prompt(rpc, "start");
        expect((await rpc.send({ type: "get_tools" })).data?.active).toEqual([]);
        expect(requestTools(rpc.requests[0])).toEqual([]);
    },
    async "renders cached models immediately and updates after background refresh"() {
        await modelLists((response) => { setTimeout(() => refreshedList(response), 2500); }, async (env) => {
            const { parts } = await terminal({ env, steps: [{ wait: "demo" }, { send: "/scoped-models\r" }, { wait: "Refreshing model catalogs…" }, { idle: 0.3 },
                { send: "refreshed" }, { wait: "Model catalogs refreshed." }, { wait: "Model Name: Refreshed" }, { idle: 0.3 }] });
            expect(parts[1]).toContain("demo");
            expect(parts[1]).toContain("Refreshing model catalogs…");
            expect(parts[1]).not.toContain("refreshed");
            expect(parts[2]).toContain("Model catalogs refreshed.");
        });
    },
    async "cancels the background refresh when the selector closes"() {
        await modelLists(laterStalls, async (env, seen) => {
            await terminal({ env, steps: [{ wait: "demo" }, { idle: 1 }, { send: "/scoped-models\r" }, { wait: "Refreshing model catalogs…" }, { idle: 0.5 }, { send: "\u001b" }, { idle: 1.5 },
                { send: "/session\r" }, { wait: "Session" }, { idle: 1 }] });
            expect(seen.requests).toBe(2);
            // Long before the program ended.
            expect(Date.now() - seen.abortedAt).toBeGreaterThan(1000);
        });
    },
    async "does not hold login behind an older stalled network catalog refresh"() {
        await modelLists(() => {}, async (env, seen) => {
            const { parts, files } = await terminal({ env: { ...env, RADIUS_API_KEY: "ambient" }, steps: [{ wait: "demo" }, { idle: 1 }, ...signIn, { wait: "Saved API key for Radius" }, { send: "/model claude-fable-5\r" }, { idle: 0.5 }] });
            // The refresh of the start was never answered.
            expect(seen.requests).toBeGreaterThanOrEqual(1);
            expect(parts.at(-1)).toContain("claude-fable-5");
            expect(JSON.parse(files["agent/auth.json"]!)).toEqual({ radius: { type: "api_key", key: "secret" } });
        });
    },
    async "completes interactive login before its bounded background refresh"() {
        await modelLists(() => {}, async (env, seen) => {
            const { parts } = await terminal({ env: { ...env, OPENAI_API_KEY: null }, steps: [{ wait: "demo" }, { idle: 1 }, ...signIn, { wait: "Saved API key for Radius" }, { idle: 1 }, { send: "x" }, { idle: 15 }] });
            expect(seen.requests).toBe(1);
            expect(parts.at(-2)).not.toContain("timed out");
            expect(parts.at(-1)).toContain("Saved API key for Radius, but its model catalog refresh timed out; using cached models.");
        });
    },
    async "selects $selected from the refreshed catalog $models"({ models, selected }: { models: string[]; selected: string }) {
        const { parts, files } = await firstSignIn(models, [{ send: "x" }, { wait: `Selected ${selected}.` }, { idle: 0.3 }]);
        expect(parts.at(-2)).toContain("Credentials saved");
        expect(parts.at(-2)).not.toContain("Error");
        expect(parts.at(-1)).not.toContain("Error");
        expect(JSON.parse(files["agent/settings.json"]!)).toMatchObject({ defaultProvider: "radius", defaultModel: selected });
    },
    async "reports an empty catalog only after refresh"() {
        const { parts, files } = await firstSignIn([], [{ send: "x" }, { wait: "no models are available" }]);
        expect(parts.at(-2)).not.toContain("no models are available");
        expect(files["agent/settings.json"] ?? "").not.toContain("defaultModel");
    },
    async "preserves a model selected during refresh"() {
        const models = { providers: { mine: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "$NEW_KEY", models: [{ id: "own" }] } } };
        await modelLists((response) => { setTimeout(() => offered(response, ["fast", "deepseek-v4.1-flash"]), 3000); }, async (env) => {
            // Another provider gets its key first, but no default model.
            const { parts } = await terminal({ bare: true, env: { ...env, OPENAI_API_KEY: null }, files: { ...onlyOther, "agent/models.json": JSON.stringify(models) }, steps: [{ wait: "No models available" }, { idle: 1 },
                { send: "/login mine\r" }, { wait: "Enter" }, { idle: 0.2 }, { send: "own-key\r" }, { wait: "no default model" }, { idle: 0.3 }, ...signIn, { wait: "Refreshing model catalog…" }, { idle: 0.3 },
                { send: "/model mine/own\r" }, { wait: "Model: own" }, { idle: 4 }] });
            expect(parts.at(-1)).not.toContain("Selected");
            expect(parts.at(-1)).not.toContain("Error");
        });
    },
    async "bounds refresh to 15 seconds"() {
        await modelLists(() => {}, async (env) => {
            const { parts } = await terminal({ bare: true, env: { ...env, OPENAI_API_KEY: null }, files: onlyOther, steps: [{ wait: "No models available" }, { idle: 1 }, ...signIn, { wait: "Refreshing model catalog…" }, { idle: 15.5 }] });
            expect(parts.at(-1)).toContain("timed out");
        });
    },
    async "dispose waits until the rotated token from a background catalog refresh is saved"() {
        await rotating(async ({ env, file, release, renewals }) => {
            setTimeout(release, 5000);
            const { files } = await terminal({ env, files: { "agent/auth.json": file }, steps: [{ wait: "demo" }, { idle: 1 }, quit, { idle: 1 }, { running: true }, { exit: true }] });
            renewed(files);
            expect(renewals()).toBe(1);
        });
    },
    async "dispose waits for a refresh started on a model runtime that session replacements retired"() {
        await rotating(async ({ env, file, release, renewals }) => {
            setTimeout(release, 6000);
            const { files } = await terminal({ env, files: { "agent/auth.json": file }, steps: [{ wait: "demo" }, { idle: 1 }, ...anew, ...anew, quit, { idle: 1 }, { running: true }, { exit: true }] });
            renewed(files);
            expect(renewals()).toBe(1);
        });
    },
    async "a retired model runtime starts no new OAuth refresh"() {
        await rotating(async ({ env, file, release, renewals }) => {
            release();
            // The refresh of the model selector begins before the replacement, and gets to the account only after it.
            const { files } = await terminal({ env, files: { "agent/auth.json": JSON.stringify({}) }, steps: [{ wait: "demo" }, { idle: 1 }, { write: ["agent/auth.json", file] }, lock(true), { send: "/model\r" },
                { wait: "Model Name" }, { idle: 0.3 }, { send: "\u001b" }, { idle: 0.3 }, ...anew, lock(false), { idle: 1 }, quit, { exit: true }] });
            untouched(files);
            expect(renewals()).toBe(0);
        });
    },
    async "a refresh waiting for the auth.json lock when its model runtime retires sends no token request"() {
        await rotating(async ({ env, file, release, renewals }) => {
            release();
            const { files } = await terminal({ env, files: { "agent/auth.json": file, "agent/auth.json.lock/held": "" }, steps: [{ wait: "demo" }, { idle: 1 }, ...anew, { remove: "agent/auth.json.lock/held" }, lock(false), { idle: 1 }, quit, { exit: true }] });
            untouched(files);
            expect(renewals()).toBe(0);
        });
    },
    async "a model runtime shared by every session stays usable after a replacement"() {
        await rotating(async ({ env, file, release, requests }) => {
            release();
            const url = `${env.PI_RATTLE_CATALOG_URL}/v1`;
            const model = { id: "first", name: "First", api: "pi-messages", provider: "radius", baseUrl: url, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 };
            const { files } = await terminal({ bare: true, args: ["--model", "radius/first"], env, files: { "agent/auth.json": JSON.stringify({ radius: { type: "oauth", access: "access", refresh: "refresh", expires: 1e14 } }),
                "agent/models-store.json": JSON.stringify({ radius: { checkedAt: 1, source: "https://radius.pi.dev", models: [model] } }) },
                steps: [{ wait: "first" }, { idle: 1 }, ...anew, { write: ["agent/auth.json", file] }, { send: "hello\r" }, { wait: "from radius" }, { idle: 0.3 }] });
            renewed(files);
            expect(requests).toContain("/v1/messages Bearer new-access");
        });
    },
    async "a login's catalog refresh cut off by a session replacement reports no timeout"() {
        await rotating(async ({ env }) => {
            const { raw, parts } = await terminal({ env, steps: [{ wait: "demo" }, { idle: 1 }, ...signIn, { wait: "Saved API key for Radius" }, { idle: 0.5 }, ...anew, { idle: 15 }, { send: "x" }] });
            expect(parts.at(-2)).toContain("New session started");
            expect(raw).not.toContain("timed out");
            expect(raw).not.toContain("could not be refreshed");
        }, () => {});
    },
    async "recovers without letting the stalled refresh overwrite the newer snapshot"() {
        const mine = { providers: { mine: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "$NEW_KEY", models: [{ id: "own" }] } } };
        await modelLists((response, count) => { setTimeout(() => offered(response, ["stale"]), count === 1 ? 5000 : 0); }, async (env) => {
            const { parts } = await terminal({ bare: true, env: { ...env, OPENAI_API_KEY: null }, files: { ...onlyOther, "agent/models.json": JSON.stringify(mine), "agent/auth.json": JSON.stringify({ radius: { type: "api_key", key: "old" } }) },
                // The refresh of the start works for the account that is signed out before the answer comes.
                steps: [{ idle: 1.5 }, { send: "/logout\r" }, { wait: "Radius" }, { idle: 0.2 }, { send: "\r" }, { wait: "Removed stored API key" }, { send: "/login mine\r" }, { wait: "Enter" }, { idle: 0.2 }, { send: "own-key\r" }, { wait: "Saved API key" }, { idle: 5 },
                    { send: "/login\r" }, { wait: "Sign in with an API key" }, { idle: 0.2 }, { send: "\u001b[B\r" }, { wait: "Radius" }, { idle: 0.2 }, { send: "mine" }, { idle: 0.3 }, { send: "\u001b" }] });
            expect(parts.at(-4)).toMatch(/Radius\b(?!.*✓)/);
            expect(parts.at(-2)).toMatch(/mine.*✓/);
        });
    },
    async "does not let a stale failure overwrite newer availability error state"() {
        await modelLists((response, count) => {
            // The refresh of the start fails after that of the sign-in is through.
            if (count === 1) setTimeout(() => response.writeHead(500).end(), 5000);
            else offered(response, ["fast"]);
        }, async (env) => {
            const { raw, parts } = await terminal({ env: { ...env, OPENAI_API_KEY: null, RADIUS_API_KEY: "ambient" }, steps: [{ wait: "demo" }, { idle: 0.5 }, ...signIn, { wait: "Saved API key for Radius" }, { idle: 6 },
                { send: "/model fast\r" }, { wait: "Model: fast" }, { send: "x" }] });
            expect(raw).not.toContain("ould not");
            expect(parts.at(-2)).toContain("Model: fast");
        });
    },
    async "does not let a stale provider-scoped failure overwrite a newer availability pass"() {
        await modelLists((response, count) => {
            if (count === 1) setTimeout(() => response.writeHead(500).end(), 4000);
            else offered(response, ["fast"]);
        }, async (env) => {
            const { parts } = await terminal({ env: { ...env, OPENAI_API_KEY: null }, steps: [{ wait: "demo" }, { idle: 0.5 }, ...signIn, { wait: "Saved API key for Radius" }, { idle: 0.3 },
                { send: "/model\r" }, { wait: "fast" }, { idle: 0.3 }, { send: "\u001b" }, { idle: 4.5 }, { send: "/model fast\r" }, { wait: "Model: fast" }, { send: "/model\r" }, { wait: "fast" }, { idle: 0.5 }, { send: "\u001b" }] });
            // The sign-in says that its own refresh failed, but the selector has no error to show.
            expect(parts.at(-2)).toContain("fast");
            expect(parts.at(-2)).not.toContain("ould not");
        });
    },
    async "does not subscribe from the stale startup rebind"() {
        // The first session is still starting when the user asks for another.
        const slow = `export default (pi) => {
            let starts = 0;
            pi.on("session_start", async (event) => {
                if (starts++ === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
                pi.setSessionName(event.reason);
            });
        };`;
        const { raw, parts } = await terminal({ files: { "agent/extensions/slow.ts": slow }, steps: [{ idle: 0.7 }, { send: "/new\r" }, { wait: "New session started" }, { idle: 0.5 },
            { send: "hello\r" }, { wait: "fixture reply" }, { idle: 0.5 }, { send: "x" }] });
        expect(parts.at(-2)!.match(/fixture reply/g)).toHaveLength(1);
        const titles = [...raw.matchAll(/\u001b\]0;([^\u0007\u001b]*)/g)].map((match) => match[1]!);
        expect(titles.at(-1)).toContain("new");
        expect(titles.slice(titles.findIndex((title) => title.includes("new"))).some((title) => title.includes("startup"))).toBe(false);
    },
    async "matches the availability snapshot without starting a catalog refresh"() {
        await modelLists(laterStalls, async (env, seen) => {
            const { parts } = await terminal({ env, steps: [{ wait: "demo" }, { idle: 1 }, { send: "/model fixture/other\r" }, { wait: "Model: other" }, { idle: 0.3 }] });
            expect(seen.requests).toBe(1);
            expect(parts[1]).not.toContain("Refreshing");
        });
    },
    async "uses a caller-owned deadline only after a cache miss"() {
        await modelLists(laterStalls, async (env, seen) => {
            const { parts } = await terminal({ env, steps: [{ wait: "demo" }, { idle: 1 }, { send: "/model not-cached\r" }, { wait: "Refreshing model catalogs…" }, { idle: 7.5 },
                { wait: "Could not refresh openai; searching cached models." }, { wait: "No matching models" }] });
            // One at the start, three attempts of the command, and the first of the selector that opens without a match.
            expect(seen.requests).toBe(5);
            expect(parts[1]).toContain("Refreshing model catalogs…");
        });
    },
    // Pi's case sends four letters as an image, which only its mocked processing lets through. This one sends a picture.
    async "preserves image attachments in the provider context"() {
        const rpc = await start([], { models: picky });
        const from = rpc.records.length;
        await rpc.send({ type: "prompt", message: "describe", images: [{ type: "image", data: picture(), mimeType: "image/png" }] } as Parameters<typeof rpc.send>[0]);
        await rpc.waitFor(({ type }) => type === "agent_settled", from);
        expect(rpc.requests[0]!.body.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: `data:image/png;base64,${picture()}` } }] });
    },
    async "uses the model selected by before_agent_start for image normalization"() {
        const rpc = await start(`export default (pi) => pi.on("before_agent_start", async (event, ctx) => {
            await pi.setModel(ctx.modelRegistry.find("fixture", "strict"));
        });`, { models: picky });
        const from = rpc.records.length;
        await rpc.send({ type: "prompt", message: "inspect", images: [{ type: "image", data: picture(), mimeType: "image/png" }] } as Parameters<typeof rpc.send>[0]);
        await rpc.waitFor(({ type }) => type === "agent_settled", from);
        expect((await rpc.send({ type: "get_state" })).data?.model?.id).toBe("strict");
        const content = (await rpc.entries()).find(({ message }) => message?.role === "user")?.message?.content as Array<{ type: string; text?: string; data?: string }>;
        expect(content.map(({ type }) => type)).toEqual(["text", "image"]);
        expect(content[0]!.text).toBe(`inspect\n\n${smaller}`);
        // The model reads what the session keeps.
        expect(JSON.stringify(rpc.requests[0]!.body)).toContain(content[1]!.data);
        expect((rpc.requests[0]!.body as { model?: string }).model).toBe("strict");
    },
    async "passes image settings and the current model profile to tool result normalization"() {
        const tool = `export default (pi) => pi.registerTool({ name: "screenshot", label: "Screenshot", description: "Return a screenshot", parameters: { type: "object", properties: {} },
            execute: async () => ({ content: [{ type: "text", text: "captured" }, { type: "image", data: "${picture()}", mimeType: "image/png" }], details: {} }) });`;
        for (const autoResize of [false, true]) {
            const rpc = await start(tool, { models: { models: [{ ...picky.models[1], id: "demo" }] }, settings: { images: { autoResize } }, toolArgs: ["--no-builtin-tools"], replies: ["call:screenshot", "done"] });
            await prompt(rpc, "take a screenshot");
            const content = (await rpc.entries()).find(({ message }) => message?.role === "toolResult")?.message?.content as Array<{ type: string; text?: string; data?: string }>;
            expect(content[1]!.data === picture()).toBe(!autoResize);
            expect(content.slice(2)).toEqual(autoResize ? [{ type: "text", text: smaller }] : []);
        }
    },
};
