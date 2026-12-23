import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

const { SseDecoder } = await import(pathToFileURL(resolve(
    process.env.PI_ROOT ?? "../pi", "packages/ai/src/utils/sse.ts",
)));
const { fauxAssistantMessage } = await import(pathToFileURL(resolve(
    process.env.PI_ROOT ?? "../pi", "packages/ai/src/providers/faux.ts",
)));
const chunks = [Buffer.from(": ping\r"), Buffer.from("\nevent: delta\n"), Buffer.from("data: é\n\ndata: tail")];
const requests = [];
const mcpRequests = [];
const mcpDeletes = [];
const notificationGets = [];
let notificationTools = ["before"];
let notifyReconnected;
const reconnected = new Promise((done) => { notifyReconnected = done; });
const pendingInitializations = new Map();
const server = createServer(async (request, response) => {
    const payload = [];
    for await (const bytes of request) payload.push(bytes);
    if (pendingInitializations.has(request.url)) {
        pendingInitializations.get(request.url)(request.socket);
        return;
    }
    if (request.url === "/mcp-notifications") {
        if (request.method === "DELETE") { response.writeHead(204).end(); return; }
        if (request.method === "GET") {
            notificationGets.push({ id: request.headers["last-event-id"], session: request.headers["mcp-session-id"] });
            response.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
            if (notificationGets.length === 1) {
                response.end("id: fixture-event\nretry: 10\n\n");
            } else {
                notificationTools = ["after"];
                response.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
                notifyReconnected();
            }
            return;
        }
        const message = JSON.parse(Buffer.concat(payload).toString());
        if (message.id === undefined) { response.writeHead(202).end(); return; }
        const result = message.method === "initialize" ? { protocolVersion: "2025-03-26",
            capabilities: { tools: { listChanged: true } }, serverInfo: { name: "test", version: "1" } }
            : { tools: notificationTools.map((name) => ({ name, inputSchema: { type: "object" } })) };
        response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "notifications" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        return;
    }
    if (request.url === "/mcp") {
        if (request.method === "DELETE") {
            mcpDeletes.push(request.headers["mcp-session-id"]);
            response.writeHead(204).end();
            return;
        }
        const message = JSON.parse(Buffer.concat(payload).toString());
        mcpRequests.push({ message, headers: request.headers });
        if (message.method === "notifications/initialized") {
            response.writeHead(202).end();
            return;
        }
        const result = message.method === "initialize" ? { protocolVersion: "2025-03-26",
            capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
            : message.method === "tools/call" ? { content: [{ type: "text", text: message.params.arguments.query }] }
            : message.params.cursor ? { tools: [{ name: "read" }] }
            : { tools: [{ name: "search" }], nextCursor: "next" };
        const record = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        if (message.method === "initialize") {
            response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "fixture-session" }).end(record);
        } else {
            response.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${record}\n\n`);
        }
        return;
    }
    requests.push({ method: request.method, contentType: request.headers["content-type"], body: Buffer.concat(payload).toString() });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of chunks) response.write(chunk);
    response.end();
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const native = new NativeSimulation(binary, process.cwd());
try {
    await native.hello();
    await native.request("init", {});
    const url = `http://127.0.0.1:${server.address().port}/fixture`;
    const body = '{"prompt":"hello"}';
    const decoder = new SseDecoder();
    const events = [...chunks.flatMap((chunk) => decoder.push(chunk)), ...decoder.end()];
    assert.deepEqual(await native.request("http.postSse", {
        url, body, headers: "Content-Type: application/json",
    }), { status: 200, events });
    assert.deepEqual(requests, [{ method: "POST", contentType: "application/json", body }]);
    await assert.rejects(native.request("http.postSse", { url: "file:///dev/null" }), /transfer failed/);
    const endpoint = url.replace("/fixture", "/mcp");
    assert.deepEqual(await native.request("mcp.tools", { url: endpoint, headers: { "X-Fixture": "value" } }), [{ name: "search" }, { name: "read" }]);
    assert.deepEqual(await native.request("mcp.tools", { url: endpoint, name: "search", arguments: { query: "hello" } }),
        { content: [{ type: "text", text: "hello" }] });
    assert.deepEqual(mcpRequests.map(({ message }) => message.method), [
        "initialize", "notifications/initialized", "tools/list", "tools/list",
        "initialize", "notifications/initialized", "tools/call",
    ]);
    assert.ok(mcpRequests.slice(0, 4).every(({ headers }) => headers["x-fixture"] === "value"));
    await assert.rejects(native.request("mcp.tools", { url: endpoint, headers: { "X-Fixture": "one\nX-Other: two" } }),
        /Invalid MCP HTTP header/);
    assert.equal(mcpRequests.length, 7);
    assert.deepEqual(mcpDeletes, ["fixture-session", "fixture-session"]);
    for (const { message, headers } of mcpRequests.filter(({ message }) => message.method !== "initialize")) {
        assert.equal(headers["mcp-protocol-version"], "2025-03-26");
        assert.equal(headers["mcp-session-id"], "fixture-session");
        if (message.method === "notifications/initialized") assert.equal(message.id, undefined);
    }
    const stdio = { command: process.execPath, args: ["-e", `
        const rl = require("node:readline").createInterface({ input: process.stdin });
        let initialized = false;
        rl.on("line", (line) => {
            const { method, id, params } = JSON.parse(line);
            if (method === "notifications/initialized" && id === undefined) { initialized = true; return; }
            const result = method === "initialize" ? { protocolVersion: "2025-06-18",
                capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
                : !initialized ? null
                : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
                : { content: [{ type: "text", text: params.arguments.text }] };
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
        });
    `] };
    assert.deepEqual(await native.request("mcp.tools", stdio), [{ name: "echo", inputSchema: { type: "object" } }]);
    assert.deepEqual(await native.request("mcp.tools", { ...stdio, name: "echo", arguments: { text: "hello" } }),
        { content: [{ type: "text", text: "hello" }] });
    const connected = await native.request("session.configureMcpTools", {
        servers: { reconnect: { url: endpoint + "-notifications", exposure: "direct" } },
    });
    assert.ok(connected.active.includes("mcp__reconnect__before"));
    const deadline = Date.now() + 3000;
    let timeout;
    try {
        await Promise.race([reconnected, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("MCP notification stream did not reconnect")), 3000);
        })]);
    } finally {
        clearTimeout(timeout);
    }
    assert.deepEqual(notificationGets, [
        { id: undefined, session: "notifications" },
        { id: "fixture-event", session: "notifications" },
    ]);
    let active;
    do {
        ({ active } = await native.request("session.refreshMcpTools"));
        if (active.includes("mcp__reconnect__after")) break;
        await new Promise((done) => setTimeout(done, 10));
    } while (Date.now() < deadline);
    assert.ok(active.includes("mcp__reconnect__after"));
    assert.ok(!active.includes("mcp__reconnect__before"));
    console.log("MCP HTTP notifications: reconnected with Last-Event-ID and refreshed the native tool catalog");
    const pendingRuns = await Promise.allSettled(Array.from({ length: 8 }, async (_, lane) => {
        for (let attempt = 0; attempt < 16; attempt++) {
            const path = `/pending/${lane}/${attempt}`;
            let timeout;
            const initialized = new Promise((done) => pendingInitializations.set(path, done));
            const pending = new NativeSimulation(binary, process.cwd());
            try {
                await pending.hello();
                await pending.request("init", {});
                await pending.request("session.configureMcpTools", {
                    servers: { slow: { url: new URL(path, endpoint).href, exposure: "direct" } },
                    background: true, startupWaitMs: 20,
                });
                const socket = await Promise.race([initialized, new Promise((_, reject) => {
                    timeout = setTimeout(() => reject(new Error("Pending MCP server did not receive initialize")), 3000);
                })]);
                await pending.request("faux.setResponses", [fauxAssistantMessage("ready")]);
                await pending.request("session.prompt", ["start"]);
                socket.destroy();
            } finally {
                clearTimeout(timeout);
                pendingInitializations.delete(path);
                await pending.close();
            }
        }
    }));
    for (const result of pendingRuns) if (result.status === "rejected") throw result.reason;
    console.log("MCP pending discovery: 128 peer disconnect and shutdown trials passed");
    const agentDir = await mkdtemp(join(process.cwd(), "build", "mcp-list-"));
    try {
        await writeFile(join(agentDir, "mcp.json"), JSON.stringify({
            mcpServers: { local: stdio, disabled: { command: "not-run", enabled: false } },
        }));
        const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, NO_COLOR: "1" };
        const exec = promisify(execFile);
        const upstream = resolve(process.env.PI_ROOT ?? "../pi", "packages/coding-agent/dist/cli.js");
        const release = realpathSync(process.env.PI_CANDIDATE ?? "build/pi");
        for (const args of [["mcp", "list"], ["mcp", "list", "--json"]]) {
            const [actual, expected] = await Promise.all([
                exec(release, args, { env, timeout: 15000 }),
                exec(process.execPath, [upstream, ...args], { env, timeout: 15000 }),
            ]);
            assert.deepEqual(actual, expected);
        }
    } finally {
        await rm(agentDir, { recursive: true, force: true });
    }
} finally {
    try {
        await native.close();
    } finally {
        await new Promise((done) => server.close(done));
    }
}
console.log("HTTP fixture: native POST, SSE differential and protocol restriction passed");
console.log("MCP HTTP fixture: native initialize, session headers, paginated tools/list and tools/call passed");
console.log("MCP stdio fixture: native initialize, notification handling, tools/list and tools/call passed");
console.log("MCP list: release text and JSON matched pinned Pi");
