import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { NativeSimulation } from "./simulation-client.mjs";

const fixtures = [
    {
        api: "openai-completions", path: "/v1/chat/completions", auth: "authorization", key: "Bearer fixture",
        body: { model: "demo", stream: true, messages: [{ role: "user", content: "hello" }] },
        frames: [
            { choices: [{ delta: { role: "assistant" } }] },
            { choices: [{ delta: { content: "hé" } }] },
            { choices: [{ delta: { content: "llo" } }] },
            "[DONE]",
        ],
    },
    {
        api: "anthropic-messages", path: "/v1/messages", auth: "x-api-key", key: "fixture",
        body: { model: "demo", stream: true, messages: [{ role: "user", content: "hello" }], max_tokens: 1024 },
        frames: [
            { type: "content_block_start", content_block: { type: "text", text: "hé" } },
            { type: "content_block_delta", delta: { type: "text_delta", text: "llo" } },
            { type: "message_stop" },
        ],
    },
    {
        api: "google-generative-ai", path: "/v1/models/demo:streamGenerateContent?alt=sse", auth: "x-goog-api-key", key: "fixture",
        body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
        frames: [
            { candidates: [{ content: { parts: [{ thought: true, text: "thinking" }, { text: "hé" }] } }] },
            { candidates: [{ content: { parts: [{ text: "llo" }] } }] },
        ],
    },
];
const received = [];
let firstDelta;
const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    const fixture = fixtures.find((candidate) => candidate.path === request.url);
    if (!fixture) {
        response.writeHead(400).end();
        return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const closed = new Promise((resolve) => response.once("close", resolve));
    for (const [index, frame] of fixture.frames.entries()) {
        if (index === fixture.frames.length - 1) await Promise.race([firstDelta, closed]);
        if (response.destroyed) return;
        response.write(`data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`);
    }
    response.end();
});
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), process.cwd());
await new Promise((done) => server.listen(0, "127.0.0.1", done));
try {
    await native.hello();
    await native.request("init", {});
    for (const fixture of fixtures) {
        const deltas = [];
        firstDelta = new Promise((resolve) => {
            native.onEvent = (event) => {
                assert.equal(event.type, "provider_text_delta");
                deltas.push(event.delta);
                resolve();
            };
        });
        const params = {
            api: fixture.api, baseUrl: `http://127.0.0.1:${server.address().port}/v1/`,
            model: "demo", prompt: "hello", apiKey: "fixture",
        };
        assert.equal(await native.request("provider.text", params), "héllo");
        assert.deepEqual(deltas, ["hé", "llo"]);
        const request = received.shift();
        assert.equal(request.path, fixture.path);
        assert.equal(request.headers[fixture.auth], fixture.key);
        assert.deepEqual(request.body, fixture.body);
    }
    await assert.rejects(native.request("provider.text", {
        api: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}`,
        model: "demo", prompt: "hello", apiKey: "fixture",
    }), /provider rejected request/);
} finally {
    try {
        await native.close();
    } finally {
        await new Promise((done) => server.close(done));
    }
}
console.log("Provider fixtures: OpenAI-compatible, Anthropic, and Google streamed text passed; HTTP errors rejected");
