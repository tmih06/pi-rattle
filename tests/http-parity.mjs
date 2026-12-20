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
const server = createServer(async (request, response) => {
    const payload = [];
    for await (const bytes of request) payload.push(bytes);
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
} finally {
    try {
        await native.close();
    } finally {
        await new Promise((done) => server.close(done));
    }
}
console.log("HTTP fixture: native POST, SSE differential and protocol restriction passed");
