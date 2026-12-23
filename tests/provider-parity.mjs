// Sends the same requests with Pi's own provider code and with the native one, for every model in Pi's catalog that uses a
// ported API, and compares what a server receives and what each side makes of the reply.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";
import { failures, replies } from "./provider-replies.mjs";

const root = resolve(process.env.PI_ROOT ?? "../pi", "packages/ai");
const { streamSimple } = await import(pathToFileURL(join(root, "dist/compat.js")));
const { getClientIdentity } = await import(pathToFileURL(join(root, "../coding-agent/dist/core/client-identity.js")));
const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "pi-messages"];
const only = process.argv[2];

const received = [];
let reply;
const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) =>
        !/^(host|connection|content-length|accept-encoding|accept-language|sec-fetch-mode|x-stainless-.*|x-goog-api-client)$/.test(name))
        .map(([name, value]) => [name, name === "user-agent" ? value.replace(/node\/[^;]+|rattle/, "runtime") : value]));
    received.push({ path: request.url, headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    const current = typeof reply === "function" ? reply(received.length) : reply;
    if (current.status) {
        response.writeHead(current.status, { "Content-Type": "application/json", ...current.headers }).end(current.body);
        return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(current.map((frame) => typeof frame === "string" ? frame
        : `${frame.type ? `event: ${frame.type}\n` : ""}data: ${JSON.stringify(frame)}\n\n`).join(""));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_API_KEY$|_proxy$/i.test(name)));
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), process.cwd(), environment);

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const image = { type: "image", data: png, mimeType: "image/png" };
const words = (text) => ({ type: "text", text });
const read = { name: "read", description: "Read a file", constrainedSampling: { type: "json_schema", strict: "prefer" },
    parameters: { type: "object", required: ["path"], properties: { path: { type: "string", description: "Path" },
        limit: { type: "number" }, mode: { type: "string", const: "text" } } } };
const bash = { name: "bash", description: "Run a command", parameters: { type: "object", required: ["command"],
    properties: { command: { type: "string" }, options: { anyOf: [{ const: 1 }, { type: "object", properties: { const: { type: "string" } } }] } } } };
const script = { name: "script", description: "Run a script", constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } },
    parameters: { type: "object", required: ["code"], properties: { code: { type: "string" } } } };
const odd = { name: "odd", description: "", constrainedSampling: { type: "json_schema", strict: "prefer" },
    parameters: { type: "object", properties: { n: { type: "integer", minimum: 1 }, list: { type: "array", minItems: 3, items: { type: "string", format: "color" } } } } };
const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 0, totalTokens: 18,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const system = (fields) => ({ role: "system", content: "You are helpful.", timestamp: 1, ...fields });
const user = (content) => ({ role: "user", content, timestamp: 2 });
const result = (id, name, content, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, content, isError, timestamp: 4 });
const answer = (model, content, stopReason = "toolUse", fields = {}) => ({ role: "assistant", content, api: model.api, provider: model.provider,
    model: model.id, usage, stopReason, timestamp: 3, ...fields });
const other = { api: "openai-responses", provider: "other", id: "foreign" };
const reasoningItem = JSON.stringify({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "hm" }], encrypted_content: "abc" });
const signature = { "openai-completions": "reasoning_content", "openai-responses": reasoningItem,
    "anthropic-messages": "c2ln", "google-generative-ai": "c2ln", "pi-messages": "c2ln" };

const transcripts = {
    plain: () => [user("hello")],
    tools: (model) => [system({ sections: { tools: "Some tools", rules: "Be brief" }, toolsAdded: [read, bash, script, odd] }), user([words("look"), image, words("")]),
        answer(model, [{ type: "thinking", thinking: "let me see", thinkingSignature: signature[model.api] }, words("Reading."),
            { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.txt" } },
            { type: "toolCall", id: "call_2|ctc_2", name: "script", arguments: { code: "echo \"hé\"\n" } }], "toolUse", { providerThinkingLevel: "low" }),
        result("call_1|fc_1", "read", [words("file"), image]), result("call_2|ctc_2", "script", [words("")]), user("go on")],
    foreign: () => [system({ toolsAdded: [read] }), user("x"),
        answer(other, [{ type: "thinking", thinking: "secret plan", thinkingSignature: reasoningItem }, { type: "text", text: "Done", textSignature: "msg_1" },
            { type: "toolCall", id: `call_${"a".repeat(70)}+/|fc_${"b".repeat(80)}`, name: "read", arguments: {}, thoughtSignature: "c2ln" }]),
        result(`call_${"a".repeat(70)}+/|fc_${"b".repeat(80)}`, "read", [image], true), user([image])],
    changes: (model) => [system({ sections: { tools: "one", rules: "two" }, toolsAdded: [read] }), user("a"), answer(model, [words("b")], "stop"),
        system({ content: "Later note", sections: { rules: "three", tools: null }, toolsAdded: [bash], toolsRemoved: [{ name: "read" }] }), user("c"),
        answer(model, [{ type: "toolCall", id: "call_9", name: "bash", arguments: { command: "ls" } }]),
        system({ content: "", toolsAdded: [script] }), user("interrupted"), answer(model, [words("partial")], "aborted"), user("again")],
};
const variants = [
    { transcript: "plain", options: {} },
    { transcript: "tools", options: { reasoning: "high", sessionId: "session-1" } },
    { transcript: "tools", options: { reasoning: "minimal", cacheRetention: "long", sessionId: "s".repeat(80), maxTokens: 5000, temperature: 0.5 } },
    { transcript: "foreign", options: { reasoning: "xhigh", cacheRetention: "none", sessionId: "session-2", toolChoice: "auto" } },
    { transcript: "changes", options: { reasoning: "medium", sessionId: "session-3", thinkingBudgets: { medium: 3000 } } },
    { transcript: "changes", options: { temperature: 1, headers: { "X-Extra": "yes", "x-gone": null } } },
];

// The JSON parsers word a syntax error differently.
const clean = (message) => JSON.parse(JSON.stringify(message, (key, value) =>
    key === "timestamp" || key === "timestampMs" || key === "durationMs" || key === "stack" ? undefined
        : key === "argumentsError" ? value.replace(/^.*\n/, "")
        : key === "errorMessage" ? value?.replace(/(SSE event \S+: ).*(; data=)/, "$1$2") : value));
async function upstream(model, messages, options) {
    const stream = streamSimple(model, { messages }, { ...options, identity: getClientIdentity() });
    for await (const event of stream) void event;
    return clean(await stream.result());
}

const differences = new Map();
let checked = 0;
async function compare(name, model, messages, options, script) {
    name = `${model.api} ${name}`;
    if (only && !name.includes(only)) return;
    checked++;
    options = { apiKey: "sk-fixture", maxRetries: 0, ...options };
    const sides = [];
    for (const run of [upstream, (...args) => native.request("provider.complete", { model: args[0], messages: args[1], options: args[2] }).then(clean)]) {
        reply = script;
        received.length = 0;
        const message = await run(model, structuredClone(messages), options);
        sides.push({ requests: received.splice(0), message });
    }
    const [expected, actual] = sides;
    const at = difference(expected, actual, "");
    if (at) {
        const key = at.path.replace(/\/\d+/g, "/*");
        const group = differences.get(key) ?? [];
        group.push({ name, ...at });
        differences.set(key, group);
    }
}
function difference(expected, actual, path) {
    if (typeof expected !== "object" || typeof actual !== "object" || !expected || !actual || Array.isArray(expected) !== Array.isArray(actual)) {
        const same = expected === actual || (typeof expected === "number" && typeof actual === "number" && Math.abs(expected - actual) < 1e-12);
        return same ? undefined : { path, expected, actual };
    }
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        const found = difference(expected[key], actual[key], `${path}/${key}`);
        if (found) return found;
    }
}

// Pi's SDK prints events it cannot parse.
console.error = () => {};
try {
    await native.hello();
    await native.request("init", {});
    const data = join(root, "src/providers/data");
    const models = [];
    // GitHub Copilot needs its own sign-in, which is not ported.
    for (const file of readdirSync(data).filter((name) => name.endsWith(".json") && !/^\.|^github-copilot/.test(name))) {
        const catalog = JSON.parse(readFileSync(join(data, file), "utf8"));
        for (const api of APIS) {
            for (const model of Object.values(catalog[api] ?? {})) {
                // The real address stays visible in the path, because some of Pi's rules look for it.
                // Message threads, which save uploading the conversation again, are not ported.
                models.push({ ...model, compat: { ...model.compat, supportsMessageThreads: false }, baseUrl: `${origin}/${model.baseUrl.replace("https://", "")}` });
            }
        }
    }
    // A gateway can end its address with a slash, and be another one than Radius.
    models.push({ ...models.find((model) => model.api === "pi-messages"), id: "mine", provider: "own", baseUrl: `${origin}/v1/` });
    const seen = new Set();
    for (const model of models) {
        for (const [index, variant] of variants.entries()) {
            await compare(`${model.provider}/${model.id} ${index}:${variant.transcript}`, model, transcripts[variant.transcript](model), variant.options,
                replies[model.api].text);
        }
        const kind = `${model.api} ${JSON.stringify(model.compat)} ${model.provider === "openrouter"}`;
        if (seen.has(kind)) continue;
        seen.add(kind);
        for (const [name, frames] of [...Object.entries(replies[model.api]), ...Object.entries(failures)]) {
            await compare(`${model.provider}/${model.id} reply:${name}`, model, transcripts.tools(model), { reasoning: "high" }, frames);
        }
    }
    console.log(`Compared ${checked} requests to ${models.length} models`);
    for (const [path, group] of differences) {
        console.log(`${group.length} × ${path}`);
        for (const { name, expected, actual } of group.slice(0, 2)) {
            console.log(`  ${name}\n    Pi:     ${JSON.stringify(expected)?.slice(0, 400)}\n    native: ${JSON.stringify(actual)?.slice(0, 400)}`);
        }
    }
    assert.equal(differences.size, 0, "the native providers differ from Pi's");
} finally {
    await native.close();
    server.closeAllConnections();
    server.close();
}
