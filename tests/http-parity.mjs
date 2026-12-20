import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const { SseDecoder } = await import(pathToFileURL(resolve(
    process.env.PI_ROOT ?? "../pi", "packages/ai/src/utils/sse.ts",
)));
const chunks = [Buffer.from(": ping\r"), Buffer.from("\nevent: delta\n"), Buffer.from("data: é\n\ndata: tail")];
const requests = [];
const mcpRequests = [];
const server = createServer(async (request, response) => {
    const payload = [];
    for await (const bytes of request) payload.push(bytes);
    if (request.url === "/mcp") {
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
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), process.cwd());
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
    assert.deepEqual(await native.request("mcp.tools", { url: endpoint }), [{ name: "search" }, { name: "read" }]);
    assert.deepEqual(await native.request("mcp.tools", { url: endpoint, name: "search", arguments: { query: "hello" } }),
        { content: [{ type: "text", text: "hello" }] });
    assert.deepEqual(mcpRequests.map(({ message }) => message.method), [
        "initialize", "notifications/initialized", "tools/list", "tools/list",
        "initialize", "notifications/initialized", "tools/call",
    ]);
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
            const result = method === "initialize" ? { protocolVersion: "2025-06-18" }
                : !initialized ? null
                : method === "tools/list" ? { tools: [{ name: "echo" }] }
                : { content: [{ type: "text", text: params.arguments.text }] };
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
        });
    `] };
    assert.deepEqual(await native.request("mcp.tools", stdio), [{ name: "echo" }]);
    assert.deepEqual(await native.request("mcp.tools", { ...stdio, name: "echo", arguments: { text: "hello" } }),
        { content: [{ type: "text", text: "hello" }] });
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
