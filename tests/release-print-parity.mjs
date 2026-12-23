import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
function execute(file, args, options, input) {
    const result = exec(file, args, options);
    result.child.stdin.end(input);
    return result;
}
async function rpcExchange(file, args, options) {
    const child = spawn(file, args, options);
    let stdout = "", stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    const done = new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`RPC exited ${code}: ${stderr}`)));
    });
    const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
    let settled = 0;
    lines.on("line", (line) => {
        stdout += line + "\n";
        const event = JSON.parse(line);
        if (event.type === "agent_settled" && ++settled === 1) send({ id: "second", type: "prompt", message: "hello again" });
        else if (event.type === "agent_settled") send({ id: "messages", type: "get_messages" });
        if (event.type !== "response") return;
        if (event.id === "before") send({ id: "steer-mode", type: "set_steering_mode", mode: "all" });
        if (event.id === "steer-mode") send({ id: "follow-up-mode", type: "set_follow_up_mode", mode: "all" });
        if (event.id === "follow-up-mode") send({ id: "compaction", type: "set_auto_compaction", enabled: false });
        if (event.id === "compaction") send({ id: "retry", type: "set_auto_retry", enabled: false });
        if (event.id === "retry") send({ id: "bad-name", type: "set_session_name", name: " \r\n " });
        if (event.id === "bad-name") send({ id: "set-name", type: "set_session_name", name: " fixture\r\nname " });
        if (event.id === "set-name") send({ id: "first", type: "prompt", message: "hello" });
        if (event.id === "messages") send({ id: "after", type: "get_state" });
        if (event.id === "after") child.stdin.end();
    });
    send({ id: "before", type: "get_state" });
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
    try { await done; } finally { clearTimeout(timer); }
    return { stdout, stderr };
}
const upstream = resolve(process.env.PI_ROOT ?? "../pi", "packages/coding-agent/dist/cli.js");
const candidate = resolve(process.env.PI_CANDIDATE ?? "build/pi");
const work = await mkdtemp(join(tmpdir(), "pi-release-print-"));
const agent = join(work, "agent");
const requests = [];
const mcpRequests = [];
const image = {
    type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};
let onAbortFixture;
let onQueueFixture;
const openai = (delta, finish_reason = null) => ({
    id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 74, model: "demo",
    choices: [{ index: 0, delta, finish_reason }],
});
const anthropic = [
    { type: "message_start", message: {
        id: "msg_fixture", type: "message", role: "assistant", model: "demo", content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 },
    } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hé" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "llo" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
];
const oauthRequests = [];
const oauthDeletes = [];
let oauthGeneration = 0;
const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = new URL(request.url, "http://localhost").pathname;
    const bytes = Buffer.concat(chunks);
    if (path === "/mcp-token-fixture") {
        const form = new URLSearchParams(bytes.toString());
        oauthRequests.push("refresh");
        if (request.headers.authorization !== "Basic " + Buffer.from("fixture-client:fixture-secret").toString("base64") ||
            form.get("grant_type") !== "refresh_token" ||
            form.get("refresh_token") !== `refresh+${oauthGeneration}` ||
            form.get("resource") !== new URL("/mcp-oauth-fixture", `http://${request.headers.host}`).href) {
            response.writeHead(400).end();
            return;
        }
        oauthGeneration++;
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            token_type: "Bearer", access_token: `access-${oauthGeneration}`,
            refresh_token: `refresh+${oauthGeneration}`, expires_in: 300,
        }));
        return;
    }
    if (request.method === "DELETE" && (path === "/mcp-fixture" || path === "/mcp-oauth-fixture")) {
        mcpRequests.push({ method: "DELETE", session: request.headers["mcp-session-id"] });
        if (path === "/mcp-oauth-fixture") oauthDeletes.push(request.headers.authorization);
        response.writeHead(204).end();
        return;
    }
    if (request.method === "GET" && path === "/mcp-fixture") {
        response.writeHead(405).end();
        return;
    }
    const body = JSON.parse(bytes);
    if (path === "/mcp-fixture" || path === "/mcp-oauth-fixture") {
        const oauth = path === "/mcp-oauth-fixture";
        const expected = oauth ? `Bearer access-${oauthGeneration}` : "Bearer fixture";
        if (oauth) oauthRequests.push(body.method);
        if (request.headers.authorization !== expected || (oauth && oauthGeneration === 0)) {
            response.writeHead(401).end();
            return;
        }
        mcpRequests.push({ method: body.method, session: request.headers["mcp-session-id"] });
        if (body.method === "notifications/initialized") {
            response.writeHead(202).end();
            return;
        }
        const result = body.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
                instructions: "Search before reading.\nFurther fixture guidance." }
            : body.method === "tools/list"
                ? { tools: [{ name: "echo", inputSchema: { type: "object", properties: { value: { type: "string" } } } }] }
                : { content: [{ type: "text", text: "http:" + body.params.arguments.value }],
                    structuredContent: { value: body.params.arguments.value }, _meta: { fixture: true } };
        const reply = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
        if (body.method === "tools/list") {
            response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "fixture-session" });
            response.end(reply);
        } else {
            response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Mcp-Session-Id": "fixture-session" });
            response.write('data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n');
            response.write(`data: ${reply}\n\n`);
        }
        return;
    }
    requests.push({ path, headers: request.headers, body });
    if (requests.at(-1).body.messages?.at(-1)?.content?.[0]?.text === "retry cancellation fixture") {
        response.writeHead(429, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "rate limit fixture", type: "rate_limit_error" } }));
        return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (path === "/v1/chat/completions") {
        const { messages, tools } = body;
        if (messages.at(-1).content?.[0]?.text === "extension tool fixture" &&
            tools?.some(({ function: definition }) => definition.name === "fixture_tool")) {
            for (const chunk of [
                openai({ role: "assistant", tool_calls: [{ index: 0, id: "extension-call", type: "function",
                    function: { name: "fixture_tool", arguments: '{"input":"sample"}' } }] }),
                openai({}, "tool_calls"),
            ]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        const prompt = messages.at(-1).content?.[0]?.text ?? messages.at(-1).content;
        if (prompt === "MCP namespace withdrawal fixture") {
            for (const chunk of [
                openai({ role: "assistant", tool_calls: [{ index: 0, id: "changing-fixture", type: "function",
                    function: { name: "codemode", arguments: JSON.stringify({ code: "return await tools.mcp__changing__echo({});" }) } }] }),
                openai({}, "tool_calls"),
            ]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        if (prompt === "MCP tool search fixture" && tools?.some(({ function: definition }) => definition.name === "tool_search")) {
            assert.ok(!tools.some(({ function: definition }) => definition.name === "mcp__http__echo"));
            const chunks = [
                openai({ role: "assistant", tool_calls: [{ index: 0, id: "search-fixture", type: "function",
                    function: { name: "tool_search", arguments: '{"query":"echo","limit":1}' } }] }),
                openai({}, "tool_calls"),
            ];
            for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        if (prompt === "MCP codemode failure fixture" && tools?.some(({ function: definition }) => definition.name === "codemode")) {
            const code = 'text("partial");\nconsole.log("log");\nconst echo = tools.MCP.HTTP.Echo; if (echo !== tools.mcp__http__echo || echo !== tools.MCP__HTTP__Echo || "MCP" in tools) throw new Error("unexpected tool aliases"); try { tools.MCP.HTTP.Missing; throw new Error("missing tool did not throw"); } catch (error) { if (!error.message.includes("tools.MCP__HTTP.Missing does not exist.")) throw error; } const result = await echo({ value: "sample" }); if (result._meta !== undefined || result.structuredContent.value !== "sample") throw new Error("unexpected MCP result"); const ns = await describeNamespace("http"); if (ns.name !== "mcp__http" || ns.description !== "Fixture tools" || ns.instructions !== "Search before reading.\\nFurther fixture guidance." || ns.tools.join() !== "mcp__http__echo" || JSON.stringify(await describeNamespace("mcp__http")) !== JSON.stringify(ns) || await describeNamespace("missing") !== undefined) throw new Error("unexpected MCP namespace"); for (const query of ["HTTP", "http.echo", { query: "echo", namespace: "http" }]) { const docs = await api(query); if (!docs.includes("// mcp__http") || !docs.includes("Search before reading. Further fixture guidance.") || !docs.includes("tools.mcp__http__echo(args:")) throw new Error("unexpected codemode api result"); } if (await api({ namespace: "missing" }) !== \'// no namespace named "missing"\') throw new Error("unexpected missing namespace response");\nthrow new Error("boom");';
            const chunks = [
                openai({ role: "assistant", tool_calls: [{ index: 0, id: "codemode-fixture", type: "function",
                    function: { name: "codemode", arguments: JSON.stringify({ code }) } }] }),
                openai({}, "tool_calls"),
            ];
            for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        const mcpName = /^MCP fixture (http|stdio)$/.exec(prompt);
        if (mcpName && tools?.some(({ function: definition }) => definition.name === `mcp__${mcpName[1]}__echo`)) {
            const chunks = [
                openai({ role: "assistant", tool_calls: [{ index: 0, id: "mcp-fixture", type: "function",
                    function: { name: `mcp__${mcpName[1]}__echo`, arguments: '{"value":"sample"}' } }] }),
                openai({}, "tool_calls"),
            ];
            for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        if (messages.at(-1).content?.[0]?.text === "abort fixture") {
            response.flushHeaders();
            onAbortFixture();
            return;
        }
        if (messages.at(-1).content?.[0]?.text === "queue fixture") {
            response.flushHeaders();
            await onQueueFixture();
        }
        if (messages.at(-1).content === "read fixture" ||
            messages.at(-1).content?.[0]?.text === "read fixture") {
            const chunks = [
                openai({ role: "assistant", tool_calls: [{
                    index: 0, id: "call_fixture", type: "function", function: { name: "read", arguments: '{"path":' },
                }] }),
                openai({ tool_calls: [{ index: 0, function: { arguments: '"fixture.txt"}' } }] }),
                openai({}, "tool_calls"),
            ];
            for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        for (const chunk of [openai({ role: "assistant", content: "hé" }),
            openai({ content: "llo" }), openai({}, "stop")]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.end("data: [DONE]\n\n");
    } else if (path === "/v1/messages") {
        const prompt = requests.at(-1).body.messages.at(-1).content;
        const events = prompt?.[0]?.text === "read fixture" ? [
            anthropic[0],
            { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_fixture", name: "read", input: {} } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' } },
            anthropic[4],
            { ...anthropic[5], delta: { stop_reason: "tool_use", stop_sequence: null } },
            anthropic[6],
        ] : anthropic;
        for (const event of events) {
            // Pi reads ahead of the events it reports, so a usage that arrives with the text would already show in them.
            if (event.type === "message_delta") await new Promise((done) => setTimeout(done, 30));
            response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
    } else if (path === "/v1beta/models/demo:streamGenerateContent") {
        const { contents } = requests.at(-1).body;
        const parts = contents.at(-1).parts;
        const chunks = parts[0].text === "read fixture" ? [
            { candidates: [{ content: { role: "model", parts: [{ functionCall: {
                name: "read", args: { path: "fixture.txt" },
            } }] }, finishReason: "STOP" }] },
        ] : [
            { candidates: [{ content: { role: "model", parts: [{ text: "hé" }] } }] },
            { candidates: [{ content: { role: "model", parts: [{ text: "llo" }] }, finishReason: "STOP" }] },
        ];
        for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.end();
    } else if (path === "/v1/responses") {
        const message = { type: "message", id: "msg_fixture", role: "assistant", content: [] };
        const text = { type: "output_text", text: "héllo", annotations: [] };
        for (const event of [
            { type: "response.output_item.added", output_index: 0, item: message },
            { type: "response.output_text.delta", output_index: 0, delta: "héllo" },
            { type: "response.output_item.done", output_index: 0, item: { ...message, content: [text] } },
            { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [] } },
        ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.end();
    } else response.end();
});

try {
    await mkdir(agent);
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const baseUrl = `${origin}/v1`;
    const providers = {
        "mock-openai": { baseUrl, api: "openai-completions", apiKey: "$FIXTURE_KEY", authHeader: true,
            headers: { "X-Shared": "provider", "X-Provider": "$FIXTURE_KEY", "X-Literal": "FIXTURE_KEY" },
            models: [{ id: "demo", headers: { "x-shared": "model" } }, { id: "vision", input: ["text", "image"] }] },
        "mock-anthropic": { baseUrl: origin, api: "anthropic-messages", apiKey: "$FIXTURE_KEY", models: [{ id: "demo" }] },
        "mock-google": { baseUrl: `${origin}/v1beta`, api: "google-generative-ai", apiKey: "$FIXTURE_KEY", models: [{ id: "demo" }] },
    };
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers }));
    const options = { cwd: work, timeout: 20000, env: {
        HOME: work, PATH: process.env.PATH, NO_COLOR: "1", PI_OFFLINE: "1", FIXTURE_KEY: "fixture",
        PI_CODING_AGENT_DIR: agent, PI_PACKAGE_DIR: resolve(upstream, "../.."),
    } };
    for (const [provider, path, header, auth] of [
        ["mock-openai", "/v1/chat/completions", "authorization", "Bearer fixture"],
        ["mock-anthropic", "/v1/messages", "x-api-key", "fixture"],
    ]) {
        const args = ["--model", `${provider}/demo`, "--no-session", "--no-tools", "--thinking", "off", "-p", "hello"];
        const expected = await execute(process.execPath, [upstream, ...args], options);
        const actual = await execute(candidate, args, options);
        assert.equal(expected.stdout, "héllo\n");
        assert.deepEqual(actual, expected);
        assert.equal(requests.length, 2);
        for (const request of requests.splice(0)) {
            assert.equal(request.path, path);
            assert.equal(request.headers[header], auth);
            if (provider === "mock-openai") {
                assert.equal(request.headers["x-shared"], "model");
                assert.equal(request.headers["x-provider"], "fixture");
                assert.equal(request.headers["x-literal"], "FIXTURE_KEY");
            }
            assert.equal(request.body.model, "demo");
            assert.equal(request.body.stream, true);
            assert.deepEqual(request.body.messages.map(({ role, content }) => ({
                role, content: typeof content === "string" ? content : content.map(({ text }) => text).join(""),
            })).filter(({ role }) => role === "user"), [{ role: "user", content: "hello" }]);
        }
    }
    const multiArgs = ["--model", "mock-openai/demo", "--no-session", "--no-tools", "--thinking", "off",
        "-p", "first prompt", "second prompt"];
    const expectedMulti = await execute(process.execPath, [upstream, ...multiArgs], options);
    assert.deepEqual(await execute(candidate, multiArgs, options), expectedMulti);
    assert.equal(expectedMulti.stdout, "héllo\n");
    assert.equal(requests.length, 4);
    for (const { body } of [requests[1], requests[3]]) {
        assert.deepEqual(body.messages.filter(({ role }) => role === "user").map(({ content }) =>
            typeof content === "string" ? content : content.map(({ text }) => text).join("")),
        ["first prompt", "second prompt"]);
    }
    requests.length = 0;
    for (const prompt of [[], [" with a suffix"]]) {
        const pipedArgs = ["--model", "mock-openai/demo", "--no-session", "--no-tools", "--thinking", "off", ...prompt];
        const input = "  piped héllo\n";
        assert.deepEqual(await execute(candidate, pipedArgs, options, input),
            await execute(process.execPath, [upstream, ...pipedArgs], options, input));
        for (const { body } of requests.splice(0)) {
            assert.equal(body.messages.at(-1).content.map(({ text }) => text).join(""), "piped héllo" + (prompt[0] ?? ""));
        }
    }
    const attachmentText = join(work, "attachment.txt");
    const attachmentEmpty = join(work, "empty.txt");
    const attachmentImage = join(work, "attachment.png");
    const attachmentData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
    await writeFile(attachmentText, "\ufeffattached héllo");
    await writeFile(attachmentEmpty, "");
    await writeFile(attachmentImage, Buffer.from(attachmentData, "base64"));
    const attachmentArgs = ["--model", "mock-openai/vision", "--no-session", "--no-tools", "--thinking", "off",
        "-p", "@./attachment.txt", "@empty.txt", "@attachment.png", "first", "second"];
    assert.deepEqual(await execute(candidate, attachmentArgs, options, " input\n"),
        await execute(process.execPath, [upstream, ...attachmentArgs], options, " input\n"));
    assert.equal(requests.length, 4);
    const firstAttachment = [
        { type: "text", text: `input<file name="${attachmentText}">\nattached héllo\n</file>\n<file name="${attachmentImage}"></file>\nfirst` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${attachmentData}` } },
    ];
    for (const { body } of [requests[0], requests[2]]) assert.deepEqual(body.messages.at(-1).content, firstAttachment);
    for (const { body } of [requests[1], requests[3]]) assert.deepEqual(body.messages.at(-1).content, [{ type: "text", text: "second" }]);
    requests.length = 0;
    const authPath = join(agent, "auth.json");
    await writeFile(authPath, JSON.stringify({
        "mock-openai": { type: "api_key", key: "$FIXTURE_KEY", env: { FIXTURE_KEY: "stored-fixture" } },
    }), { mode: 0o600 });
    for (const key of [undefined, "explicit-fixture"]) {
        const args = ["--model", "mock-openai/demo", "--no-session", "--no-tools", "--thinking", "off", "-p", "hello"];
        if (key) args.push("--api-key", key);
        assert.deepEqual(await execute(candidate, args, options), await execute(process.execPath, [upstream, ...args], options));
        for (const { headers } of requests.splice(0)) {
            assert.equal(headers.authorization, `Bearer ${key ?? "stored-fixture"}`);
            assert.equal(headers["x-provider"], key ? "fixture" : "stored-fixture");
        }
    }
    await rm(authPath);
    await writeFile(join(work, "fixture.txt"), "release tool fixture");
    const toolArgs = ["--model", "mock-openai/demo", "--no-session", "--tools", "read", "--thinking", "off", "-p", "read fixture"];
    const expectedTool = await execute(process.execPath, [upstream, ...toolArgs], options);
    assert.deepEqual(await execute(candidate, toolArgs, options), expectedTool);
    assert.equal(expectedTool.stdout, "héllo\n");
    assert.equal(requests.length, 4);
    for (const request of [requests[0], requests[2]]) {
        assert.deepEqual(request.body.tools.map(({ function: tool }) => tool.name), ["read"]);
    }
    for (const request of [requests[1], requests[3]]) {
        const toolResult = request.body.messages.at(-1);
        assert.equal(toolResult.role, "tool");
        assert.equal(toolResult.tool_call_id, "call_fixture");
        assert.equal(toolResult.content, "release tool fixture");
        const [call] = request.body.messages.at(-2).tool_calls;
        assert.equal(call.function.name, "read");
        assert.deepEqual(JSON.parse(call.function.arguments), { path: "fixture.txt" });
    }
    requests.length = 0;
    const anthToolArgs = toolArgs.map((arg) => arg === "mock-openai/demo" ? "mock-anthropic/demo" : arg);
    const expectedAnthropicTool = await execute(process.execPath, [upstream, ...anthToolArgs], options);
    assert.deepEqual(await execute(candidate, anthToolArgs, options), expectedAnthropicTool);
    assert.equal(expectedAnthropicTool.stdout, "héllo\n");
    assert.equal(requests.length, 4);
    for (const request of [requests[0], requests[2]]) {
        assert.deepEqual(request.body.tools.map(({ name }) => name), ["read"]);
    }
    for (const request of [requests[1], requests[3]]) {
        const [block] = request.body.messages.at(-1).content;
        assert.equal(block.type, "tool_result");
        assert.equal(block.tool_use_id, "call_fixture");
        assert.equal(block.content, "release tool fixture");
    }
    requests.length = 0;
    const googleToolArgs = toolArgs.map((arg) => arg === "mock-openai/demo" ? "mock-google/demo" : arg);
    const expectedGoogleTool = await execute(process.execPath, [upstream, ...googleToolArgs], options);
    assert.deepEqual(await execute(candidate, googleToolArgs, options), expectedGoogleTool);
    assert.equal(expectedGoogleTool.stdout, "héllo\n");
    assert.equal(requests.length, 4);
    for (const request of requests) {
        assert.equal(request.path, "/v1beta/models/demo:streamGenerateContent");
        assert.equal(request.headers["x-goog-api-key"], "fixture");
        assert.deepEqual(request.body.tools[0].functionDeclarations.map(({ name }) => name), ["read"]);
    }
    for (const request of [requests[1], requests[3]]) {
        assert.deepEqual(request.body.contents.at(-2).parts, [{ functionCall: { name: "read", args: { path: "fixture.txt" } } }]);
        assert.deepEqual(request.body.contents.at(-1).parts, [{ functionResponse: { name: "read", response: { output: "release tool fixture" } } }]);
    }
    requests.length = 0;
    const normalize = ({ stdout, stderr }) => ({
        stdout: stdout.replace(/("(?:id|responseId|sessionId|timestamp|durationMs)":)("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?)/g,
            '$1"<normalized>"'),
        stderr,
    });
    const bashExchange = async (file, prefix) => {
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session",
            "--no-tools", "--no-extensions", "--thinking", "off", "--mode", "rpc"], options);
        const done = new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("close", resolve);
        });
        const send = (request) => child.stdin.write(JSON.stringify(request) + "\n");
        const records = [];
        const lines = createInterface({ input: child.stdout });
        lines.on("line", (line) => {
            const record = JSON.parse(line);
            records.push(record);
            if (record.type === "response" && record.id === "done") {
                send({ id: "cancelled", type: "bash", command: "printf waiting; sleep 15" });
            } else if (record.type === "bash_execution_update" && record.id === "cancelled") {
                send({ id: "during-bash", type: "get_commands" });
            } else if (record.type === "response" && record.id === "during-bash") {
                send({ id: "bash-state", type: "get_state" });
            } else if (record.type === "response" && record.id === "bash-state") {
                send({ id: "abort-bash", type: "abort_bash" });
            } else if (record.type === "response" && record.id === "cancelled") {
                send({ id: "history", type: "get_messages" });
                child.stdin.end();
            }
        });
        send({ id: "done", type: "bash", command: "printf fixture; exit 7", excludeFromContext: true });
        const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
        try { assert.equal(await done, 0); } finally { clearTimeout(timer); }
        const replies = records.filter(({ type }) => type === "response");
        assert.deepEqual(replies.find(({ id }) => id === "done").data,
            { output: "fixture", exitCode: 7, cancelled: false, truncated: false });
        assert.deepEqual(replies.find(({ id }) => id === "cancelled").data,
            { output: "waiting", cancelled: true, truncated: false });
        assert.equal(replies.find(({ id }) => id === "abort-bash").success, true);
        assert.deepEqual(replies.find(({ id }) => id === "during-bash").data, { commands: [] });
        assert.equal(replies.find(({ id }) => id === "bash-state").data.isStreaming, false);
        assert.equal(replies.find(({ id }) => id === "history").data.messages[0].excludeFromContext, true);
        return JSON.parse(JSON.stringify(records, (key, value) => key === "timestamp" || key === "sessionId" ? "<normalized>" : value));
    };
    assert.deepEqual(await bashExchange(candidate, []), await bashExchange(process.execPath, [upstream]));
    for (const provider of ["mock-openai", "mock-anthropic"]) {
        const jsonArgs = ["--model", `${provider}/demo`, "--no-session", "--no-tools", "--thinking", "off", "--mode", "json", "hello"];
        const expectedJson = await execute(process.execPath, [upstream, ...jsonArgs], options);
        const actualJson = await execute(candidate, jsonArgs, options);
        assert.deepEqual(normalize(actualJson), normalize(expectedJson), provider);
        const rpcArgs = ["--model", `${provider}/demo`, "--no-session", "--no-tools", "--thinking", "off", "--mode", "rpc"];
        const settingsFile = join(agent, "settings.json");
        await rm(settingsFile, { force: true });
        const expectedRpc = await rpcExchange(process.execPath, [upstream, ...rpcArgs], options);
        const expectedSettings = JSON.parse(await readFile(settingsFile, "utf8"));
        assert.equal(expectedSettings.compaction.enabled, false);
        assert.equal(expectedSettings.retry.enabled, false);
        await rm(settingsFile, { force: true });
        const actualRpc = await rpcExchange(candidate, rpcArgs, options);
        assert.deepEqual(normalize(actualRpc), normalize(expectedRpc), `${provider} RPC`);
        assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), expectedSettings, `${provider} RPC settings`);
    }
    const abortExchange = async (file, prefix) => {
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const records = [];
        const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
        onAbortFixture = () => send({ id: "active", type: "get_state" });
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            records.push(record);
            if (record.id === "active") send({ id: "abort", type: "abort" });
            if (record.id === "abort") send({ id: "idle", type: "get_state" });
            if (record.id === "idle") child.stdin.end();
        });
        send({ id: "prompt", type: "prompt", message: "abort fixture" });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
            assert.equal(code, 0);
        } finally {
            clearTimeout(timer);
            onAbortFixture = undefined;
        }
        assert.equal(records.find(({ id }) => id === "active").data.isStreaming, true);
        assert.equal(records.find(({ id }) => id === "idle").data.isStreaming, false);
        assert.equal(records.find(({ type, message }) => type === "message_end" && message.role === "assistant").message.stopReason, "aborted");
        assert.equal(records.find(({ type }) => type === "agent_settled").aborted, true);
        return normalize({ stdout: records.filter(({ type }) => type === "response").map(JSON.stringify).join("\n"), stderr: "" });
    };
    assert.deepEqual(await abortExchange(candidate, []), await abortExchange(process.execPath, [upstream]));
    const modelExchange = async (file, prefix) => {
        const commands = [
            { id: "models", type: "get_available_models" },
            { id: "invalid", type: "set_model", provider: "mock-openai", modelId: "missing" },
            { id: "set", type: "set_model", provider: "mock-anthropic", modelId: "demo" },
            { id: "cycle", type: "cycle_model" },
            { id: "state", type: "get_state" },
        ];
        const before = requests.length;
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const records = {};
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const send = (record) => child.stdin.write(JSON.stringify(record) + "\n");
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "agent_settled") {
                if (records.cycle) child.stdin.end();
                else send(commands.shift());
            }
            if (record.type !== "response") return;
            records[record.id] = record;
            if (record.command === "prompt") return;
            if (record.id === "set" || record.id === "state") send({
                id: record.id + "-prompt", type: "prompt", message: "selected model",
            });
            else send(commands.shift());
        });
        send(commands.shift());
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0, stderr);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.equal(records.invalid.error, "Model not found: mock-openai/missing");
        assert.equal(records.set.data.provider, "mock-anthropic");
        assert.equal(records.state.data.model.provider, records.cycle.data.model.provider);
        const providerPaths = requests.slice(before).map(({ path }) => path);
        assert.equal(providerPaths[0], "/v1/messages");
        assert.equal(providerPaths.length, 2);
        delete records.state.data.sessionId;
        return { records, providerPaths };
    };
    assert.deepEqual(await modelExchange(candidate, []), await modelExchange(process.execPath, [upstream]));
    const thinkingProviders = {
        ...providers,
        "mock-openai": { ...providers["mock-openai"], models: [
            { ...providers["mock-openai"].models[0], reasoning: true, thinkingLevelMap: { minimal: null, xhigh: "high" } },
        ] },
    };
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: thinkingProviders }));
    const thinkingExchange = async (file, prefix) => {
        const before = requests.length;
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const commands = [
            { id: "levels", type: "get_available_thinking_levels" },
            { id: "set", type: "set_thinking_level", level: "minimal" },
            { id: "clamped", type: "get_state" },
            { id: "cycle", type: "cycle_thinking_level" },
            { id: "prompt", type: "prompt", message: "reasoning fixture" },
            { id: "model", type: "set_model", provider: "mock-anthropic", modelId: "demo" },
            { id: "off", type: "get_state" },
            { id: "no-cycle", type: "cycle_thinking_level" },
        ];
        const records = {};
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const next = () => {
            const record = commands.shift();
            if (record) child.stdin.write(JSON.stringify(record) + "\n");
            else child.stdin.end();
        };
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "response") {
                records[record.id] = record;
                if (record.command !== "prompt") next();
            } else if (record.type === "agent_settled") next();
        });
        next();
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0, stderr);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.deepEqual(records.levels.data.levels, ["off", "low", "medium", "high", "xhigh"]);
        assert.equal(records.clamped.data.thinkingLevel, "low");
        assert.equal(records.cycle.data.level, "medium");
        assert.equal(records.off.data.thinkingLevel, "off");
        assert.equal(records["no-cycle"].data, null);
        assert.equal(requests.slice(before).length, 1);
        assert.equal(requests[before].body.reasoning_effort, "medium");
        delete records.clamped.data.sessionId;
        delete records.off.data.sessionId;
        return records;
    };
    assert.deepEqual(await thinkingExchange(candidate, []), await thinkingExchange(process.execPath, [upstream]));
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers }));
    const cancelRetry = async (file, prefix) => {
        await writeFile(join(agent, "settings.json"), JSON.stringify({
            retry: { enabled: true, maxRetries: 1, baseDelayMs: 10000 },
        }));
        const before = requests.length;
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const records = [];
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            records.push(record);
            if (record.type === "auto_retry_start") send({ id: "cancel", type: "abort_retry" });
            if (record.type === "agent_settled") child.stdin.end();
        });
        send({ id: "prompt", type: "prompt", message: "retry cancellation fixture" });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0, stderr);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.equal(requests.length - before, 1);
        const retry = records.find(({ type }) => type === "auto_retry_start");
        assert.equal(retry.delayMs, 10000);
        assert.deepEqual(records.find(({ type }) => type === "auto_retry_end"), {
            type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled",
        });
        return records.find(({ id }) => id === "cancel");
    };
    const queueSettingsFile = join(agent, "settings.json");
    const queueSettings = await readFile(queueSettingsFile);
    try {
        assert.deepEqual(await cancelRetry(candidate, []), await cancelRetry(process.execPath, [upstream]));
    } finally {
        await writeFile(queueSettingsFile, queueSettings);
    }
    const queueExchange = async (file, prefix) => {
        requests.length = 0;
        const child = spawn(file, [...prefix, "--model", "mock-openai/vision", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const send = (id, type, fields = {}) => child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
        const records = [];
        let release;
        onQueueFixture = () => {
            send("discard", "steer", { message: "discarded" });
            return new Promise((resolve) => { release = resolve; });
        };
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            records.push(record);
            if (record.id === "discard") send("clear", "clear_queue");
            if (record.id === "clear") send("follow", "follow_up", { message: "follow", images: [image] });
            if (record.id === "follow") send("steering", "steer", { message: "steering", images: [image] });
            if (record.id === "steering") send("queued", "prompt", { message: "also steering", streamingBehavior: "steer", images: [image] });
            if (record.id === "queued") send("busy", "prompt", { message: "not queued" });
            if (record.id === "busy") send("pending", "get_state");
            if (record.id === "pending") release();
            if (record.type === "agent_settled") child.stdin.end();
        });
        send("start", "prompt", { message: "queue fixture", images: [image] });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0);
        } finally {
            clearTimeout(timer);
            release?.();
            onQueueFixture = undefined;
        }
        const pending = records.find(({ id }) => id === "pending");
        assert.equal(pending.data.pendingMessageCount, 3);
        assert.deepEqual(requests.map(({ body }) => body.messages.at(-1).content[0].text), ["queue fixture", "also steering", "follow"]);
        assert.deepEqual(requests[1].body.messages.slice(-2).map(({ content }) => content[0].text), ["steering", "also steering"]);
        const expectedImage = { type: "image_url", image_url: { url: `data:image/png;base64,${image.data}` } };
        for (const { body } of requests) assert.deepEqual(body.messages.at(-1).content[1], expectedImage);
        assert.deepEqual(requests[1].body.messages.at(-2).content[1], expectedImage);
        return normalize({ stdout: records.filter(({ type }) => type === "response").map(JSON.stringify).join("\n"), stderr: "" });
    };
    assert.deepEqual(await queueExchange(candidate, []), await queueExchange(process.execPath, [upstream]));
    const idleQueueExchange = async (file, prefix) => {
        requests.length = 0;
        const commands = [
            { id: "discard", type: "follow_up", message: "discarded while idle" },
            { id: "clear", type: "clear_queue" },
            { id: "steer", type: "steer", message: "queued steering", images: [image] },
            { id: "follow", type: "follow_up", message: "queued follow-up", images: [image] },
            { id: "state", type: "get_state" },
            { id: "prompt", type: "prompt", message: "start queued turn" },
        ];
        const child = spawn(file, [...prefix, "--model", "mock-openai/vision", "--no-session",
            "--no-tools", "--thinking", "off", "--mode", "rpc"], options);
        let stderr = "";
        const responses = [];
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const send = (command) => child.stdin.write(JSON.stringify(command) + "\n");
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "agent_settled") child.stdin.end();
            if (record.type !== "response") return;
            responses.push(record);
            if (responses.length < commands.length) send(commands[responses.length]);
        });
        send(commands[0]);
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.deepEqual(responses.find(({ id }) => id === "clear").data, { steering: [], followUp: ["discarded while idle"] });
        assert.equal(responses.find(({ id }) => id === "state").data.pendingMessageCount, 2);
        const messages = requests.map(({ body }) => body.messages.filter(({ role }) => role === "user")
            .map(({ content }) => content[0].text));
        assert.deepEqual(messages, [["start queued turn", "queued steering"], ["start queued turn", "queued steering", "queued follow-up"]]);
        for (const { body } of requests) assert.equal(body.messages.at(-1).content[1]?.image_url?.url,
            `data:image/png;base64,${image.data}`);
        return normalize({ stdout: responses.map(JSON.stringify).join("\n"), stderr });
    };
    assert.deepEqual(await idleQueueExchange(candidate, []), await idleQueueExchange(process.execPath, [upstream]));
    const newSessionExchange = async (file, prefix, persistent) => {
        const sessionDir = join(work, "rpc new");
        await rm(sessionDir, { recursive: true, force: true });
        const commands = [
            { id: "old", type: "get_state" },
            { id: "prompt-old", type: "prompt", message: "old transcript" },
            { id: "name", type: "set_session_name", name: "old name" },
            { id: "queued", type: "follow_up", message: "discard on reset" },
            { id: "reset", type: "new_session", parentSession: "parent.jsonl" },
            { id: "fresh", type: "get_state" },
            { id: "empty", type: "get_messages" },
            { id: "prompt-new", type: "prompt", message: "new transcript" },
            { id: "cloned", type: "clone" },
            { id: "clone-state", type: "get_state" },
            { id: "clone-history", type: "get_messages" },
            { id: "targets", type: "get_fork_messages" },
            { id: "invalid-fork", type: "fork", entryId: "missing" },
            { id: "forked", type: "fork" },
            { id: "fork-state", type: "get_state" },
        ];
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-tools", "--thinking", "off", "--mode", "rpc",
            ...(persistent ? ["--session-dir", sessionDir] : ["--no-session"])], options);
        const data = {};
        let stderr = "";
        let index = 0;
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const advance = () => {
            if (index < commands.length) {
                const command = commands[index++];
                if (command.id === "forked") command.entryId = data.targets.messages[0].entryId;
                child.stdin.write(JSON.stringify(command) + "\n");
            }
            else child.stdin.end();
        };
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "agent_settled") advance();
            if (record.type !== "response") return;
            data[record.id] = record.data;
            if (!record.success) data[record.id] = record.error;
            if (record.command !== "prompt" || !record.success) advance();
        });
        advance();
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.deepEqual(data.reset, { cancelled: false });
        assert.notEqual(data.old.sessionId, data.fresh.sessionId);
        assert.equal(data.fresh.sessionName, undefined);
        assert.equal(data.fresh.pendingMessageCount, 0);
        assert.equal(data.fresh.messageCount, 0);
        assert.deepEqual(data.empty, { messages: [] });
        assert.deepEqual(data.cloned, { cancelled: false });
        assert.notEqual(data["clone-state"].sessionId, data.fresh.sessionId);
        assert.deepEqual(data["clone-history"].messages.filter(({ role }) => role === "user")
            .map(({ content }) => content[0].text), ["new transcript"]);
        assert.equal(data["invalid-fork"], "Invalid entry ID for forking");
        assert.deepEqual(data.forked, { text: "new transcript", cancelled: false });
        assert.notEqual(data["fork-state"].sessionId, data["clone-state"].sessionId);
        assert.ok(data["fork-state"].messageCount < data["clone-state"].messageCount);
        if (persistent) {
            assert.equal((await readdir(sessionDir)).length, 3);
            const latest = (await readFile(data.fresh.sessionFile, "utf8")).trimEnd().split("\n").map(JSON.parse);
            assert.equal(latest[0].parentSession, "parent.jsonl");
            assert.deepEqual(latest.filter((entry) => entry.type === "message" && entry.message.role === "user")
                .map(({ message }) => message.content[0].text), ["new transcript"]);
            assert.equal(JSON.parse((await readFile(data["clone-state"].sessionFile, "utf8")).split("\n")[0]).parentSession,
                data.fresh.sessionFile);
        } else assert.equal(data.fresh.sessionFile, undefined);
        for (const state of [data.old, data.fresh, data["clone-state"], data["fork-state"]]) {
            if (state.sessionFile) state.sessionFile = "<normalized>";
        }
        data.targets.messages[0].entryId = "<normalized>";
        return normalize({ stdout: JSON.stringify(data), stderr });
    };
    for (const persistent of [true, false]) {
        assert.deepEqual(await newSessionExchange(candidate, [], persistent),
            await newSessionExchange(process.execPath, [upstream], persistent));
    }
    const sessionPath = join(work, "resume.jsonl");
    const sessionHeader = { type: "session", version: 3, id: "saved-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: work };
    const sessionSeed = [
        sessionHeader,
        { type: "model_change", id: "model", parentId: null, timestamp: sessionHeader.timestamp, provider: "mock-openai", modelId: "demo" },
        { type: "message", id: "previous", parentId: "model", timestamp: sessionHeader.timestamp,
            message: { role: "user", content: [{ type: "text", text: "previous prompt" }], timestamp: 1 } },
    ].map(JSON.stringify).join("\n") + "\n";
    const savedArgs = ["--session", sessionPath, "--no-tools", "--thinking", "off", "--mode", "json", "hello"];
    const compactExchange = async (file, prefix) => {
        const compactPath = join(work, "compact.jsonl");
        const received = requests.length;
        await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
        await writeFile(compactPath, sessionSeed + [
            { type: "message", id: "reply", parentId: "previous", timestamp: sessionHeader.timestamp,
                message: { role: "assistant", content: [{ type: "text", text: "previous reply" }],
                    api: "openai-completions", provider: "mock-openai", model: "demo", stopReason: "stop", timestamp: 2,
                    usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 8 } } },
            { type: "message", id: "last", parentId: "reply", timestamp: sessionHeader.timestamp,
                message: { role: "user", content: [{ type: "text", text: "retained prompt" }], timestamp: 3 } },
            { type: "thinking_level_change", id: "thinking", parentId: "last", timestamp: sessionHeader.timestamp, thinkingLevel: "off" },
        ].map(JSON.stringify).join("\n") + "\n");
        const child = spawn(file, [...prefix, "--session", compactPath, "--thinking", "off", "--mode", "rpc"], options);
        let stderr = "";
        const records = [];
        const send = (id, type, fields = {}) => child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            records.push(record);
            if (record.id === "compact") send("again", "compact");
            if (record.id === "again") child.stdin.end();
        });
        send("compact", "compact", { customInstructions: "Preserve fixture details." });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
            assert.equal(code, 0, stderr);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.equal(requests.length - received, 1, JSON.stringify(records));
        const { messages, tools } = requests.at(-1).body;
        assert.equal(tools, undefined);
        assert.deepEqual(messages.map((message) => message.role), ["system", "user"]);
        const compacted = records.find((record) => record.id === "compact");
        assert.equal(compacted.success, true, JSON.stringify(records));
        assert.equal(compacted.data.firstKeptEntryId, "last");
        assert.equal(compacted.data.summary, "héllo");
        assert.equal(records.find((record) => record.id === "again").error, "Already compacted");
        const persisted = (await readFile(compactPath, "utf8")).trimEnd().split("\n").map(JSON.parse).at(-1);
        assert.equal(persisted.type, "compaction");
        assert.equal(persisted.summary, compacted.data.summary);
        assert.equal(persisted.firstKeptEntryId, compacted.data.firstKeptEntryId);
        assert.equal(persisted.parentId, "thinking");
        await rm(join(agent, "settings.json"), { force: true });
        return { records, messages };
    };
    assert.deepEqual(await compactExchange(candidate, []), await compactExchange(process.execPath, [upstream]),
        "Manual RPC compaction");
    const switchProject = join(work, "switch-project");
    await mkdir(switchProject);
    await writeFile(join(switchProject, "AGENTS.md"), "Switched project instructions");
    const switchPath = join(switchProject, "switch.jsonl");
    const switchExchange = async (file, prefix) => {
        await writeFile(switchPath, sessionSeed.replace(JSON.stringify(sessionHeader),
            JSON.stringify({ ...sessionHeader, cwd: switchProject })));
        const before = requests.length;
        const child = spawn(file, [...prefix, "--model", "mock-openai/demo", "--no-session", "--no-tools",
            "--thinking", "off", "--mode", "rpc"], options);
        const records = {};
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const send = (id, type, params = {}) => child.stdin.write(JSON.stringify({ id, type, ...params }) + "\n");
        createInterface({ input: child.stdout }).on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "agent_settled") child.stdin.end();
            if (record.type !== "response") return;
            records[record.id] = record;
            if (record.id === "queued") send("switch", "switch_session", { sessionPath: switchPath });
            if (record.id === "switch") send("state", "get_state");
            if (record.id === "state") send("prompt", "prompt", { message: "after switch" });
        });
        send("queued", "follow_up", { message: "discard on switch" });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try {
            assert.equal(await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }), 0, stderr);
        } finally { clearTimeout(timer); }
        assert.equal(stderr, "");
        assert.deepEqual(records.switch.data, { cancelled: false });
        assert.equal(records.state.data.sessionFile, switchPath);
        assert.equal(records.state.data.sessionId, sessionHeader.id);
        assert.equal(records.state.data.pendingMessageCount, 0);
        assert.equal(requests.length - before, 1);
        const messages = requests.at(-1).body.messages;
        assert.match(messages[0].content, /Switched project instructions/);
        assert.deepEqual(messages.slice(1).map(({ content }) => content[0].text), ["previous prompt", "after switch"]);
        const journal = (await readFile(switchPath, "utf8")).trimEnd().split("\n").map(JSON.parse);
        assert.equal(journal.at(-1).message.role, "assistant");
        return { records, messages };
    };
    assert.deepEqual(await switchExchange(candidate, []), await switchExchange(process.execPath, [upstream]), "cross-project RPC switch");
    const replay = async (file, args) => {
        await writeFile(sessionPath, sessionSeed);
        requests.length = 0;
        const result = await execute(file, [...args, ...savedArgs], options);
        const entries = (await readFile(sessionPath, "utf8")).trimEnd().split("\n").map(JSON.parse);
        assert.deepEqual(entries[0], sessionHeader);
        assert.equal(entries.at(-1).parentId, entries.at(-2).id);
        assert.deepEqual(entries.at(-2).message.content, [{ type: "text", text: "hello" }]);
        assert.equal(entries.at(-1).message.role, "assistant");
        return { output: normalize(result), requestMessages: requests[0].body.messages };
    };
    const expectedSaved = await replay(process.execPath, [upstream]);
    const actualSaved = await replay(candidate, []);
    assert.deepEqual(actualSaved, expectedSaved, "Resume explicit JSONL session");
    assert.deepEqual(actualSaved.requestMessages.slice(-2), [
        { role: "user", content: [{ type: "text", text: "previous prompt" }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);
    const savedRpcArgs = ["--session", sessionPath, "--no-tools", "--thinking", "off", "--mode", "rpc"];
    const replayRpc = async (file, args) => {
        await rm(join(agent, "settings.json"), { force: true });
        await writeFile(sessionPath, sessionSeed);
        const result = await rpcExchange(file, [...args, ...savedRpcArgs], options);
        const entries = (await readFile(sessionPath, "utf8")).trimEnd().split("\n").map(JSON.parse);
        assert.equal(entries.find((entry) => entry.type === "session_info").name, "fixture name");
        assert.equal(entries.at(-1).message.role, "assistant");
        return normalize(result);
    };
    const expectedSavedRpc = await replayRpc(process.execPath, [upstream]);
    const actualSavedRpc = await replayRpc(candidate, []);
    assert.deepEqual(actualSavedRpc, expectedSavedRpc, "Resume explicit JSONL session in RPC");
    const historyReplay = async (file, prefix, saved) => {
        const request = (id, type, fields = {}) => JSON.stringify({ id, type, ...fields });
        const handle = saved ? ["--session", sessionPath] : ["--no-session", "--model", "mock-openai/demo"];
        const branchEntries = [
            { type: "label", id: "old-label", parentId: "previous", timestamp: "2026-01-01T00:00:02.000Z", targetId: "previous", label: "old" },
            { type: "label", id: "current-label", parentId: "previous", timestamp: "2026-01-01T00:00:01.000Z", targetId: "previous", label: "current" },
        ];
        await writeFile(sessionPath, sessionSeed + branchEntries.map((entry) => JSON.stringify(entry) + "\n").join(""));
        const { stdout, stderr } = await execute(file,
            [...prefix, ...handle, "--no-tools", "--thinking", "off", "--mode", "rpc"], options, [
                request("all", "get_entries"),
                request("since", "get_entries", { since: saved ? "previous" : "missing" }),
                request("missing", "get_entries", { since: "missing" }),
                request("fork", "get_fork_messages"),
                request("tree", "get_tree"),
                request("stats", "get_session_stats"),
                "",
            ].join("\n"));
        assert.equal(stderr, "");
        const result = Object.fromEntries(stdout.trimEnd().split("\n").map(JSON.parse).map(({ id, ...record }) => [id, record]));
        assert.deepEqual(result.fork.data.messages, saved ? [{ entryId: "previous", text: "previous prompt" }] : []);
        assert.equal(result.missing.error, "Entry not found: missing");
        assert.equal(result.all.data.leafId, result.all.data.entries.at(-1).id);
        assert.equal(result.tree.data.leafId, result.all.data.leafId);
        assert.equal(result.tree.data.tree[0].entry.id, result.all.data.entries[0].id);
        assert.equal(result.stats.data.userMessages, saved ? 1 : 0);
        assert.equal(result.stats.data.totalMessages, saved ? 1 : 0);
        assert.equal(result.stats.data.contextUsage.tokens, saved ? 4 : 0);
        assert.deepEqual(result.stats.data.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
        if (!saved) delete result.stats.data.sessionId;
        if (saved) {
            assert.deepEqual(result.since.data.entries.slice(0, 2), branchEntries);
            assert.equal(result.since.data.entries.at(-1).type, "thinking_level_change");
            const previous = result.tree.data.tree[0].children[0];
            assert.equal(previous.label, "current");
            assert.equal(previous.labelTimestamp, branchEntries[1].timestamp);
            assert.deepEqual(previous.children.map(({ entry }) => entry.id), ["current-label", "old-label"]);
        }
        const ids = new Map(result.all.data.entries.map(({ id }, index) => [id, index]));
        return JSON.parse(JSON.stringify(result, (key, value) => {
            if (key === "timestamp") return "<normalized>";
            if (["id", "parentId", "leafId", "entryId"].includes(key) && ids.has(value)) return ids.get(value);
            return value;
        }));
    };
    for (const saved of [true, false]) {
        assert.deepEqual(await historyReplay(candidate, [], saved), await historyReplay(process.execPath, [upstream], saved));
    }
    const defaultDir = join(agent, "sessions", `--${work.slice(1).replaceAll("/", "-")}--`);
    const configuredDir = join(work, "custom sessions");
    const modelArgs = ["--model", "mock-openai/demo", "--no-tools", "--thinking", "off"];
    const commandsProject = join(work, "command-project");
    const projectPrompts = join(commandsProject, ".pi", "prompts");
    const userSkills = join(agent, "skills", "fixture-skill");
    await mkdir(projectPrompts, { recursive: true });
    await mkdir(userSkills, { recursive: true });
    await writeFile(join(projectPrompts, "fixture-prompt.md"), "---\ndescription: Project fixture\n---\nProject body $1\n");
    await writeFile(join(userSkills, "SKILL.md"), "---\nname: fixture-skill\ndescription: User fixture\n---\nUser body\n");
    const extraPrompt = join(commandsProject, "extra.md");
    await writeFile(extraPrompt, "---\ndescription: Explicit fixture\n---\nExtra body\n");
    const commandList = async (file, prefix, flags) => {
        const result = await execute(file, [...prefix, ...modelArgs, "--mode", "rpc", "--no-session", "--no-extensions", ...flags],
            { ...options, cwd: commandsProject }, '{"id":"commands","type":"get_commands"}\n');
        assert.equal(result.stderr, "");
        const response = JSON.parse(result.stdout);
        assert.equal(response.success, true, JSON.stringify(response));
        return response.data.commands;
    };
    for (const [flags, names] of [
        [["--approve"], ["fixture-prompt", "skill:fixture-skill"]],
        [["--no-approve"], ["skill:fixture-skill"]],
        [["--approve", "--no-skills", "--no-prompt-templates", "--prompt-template", extraPrompt], ["extra"]],
    ]) {
        const expected = await commandList(process.execPath, [upstream], flags);
        assert.deepEqual(expected.map(({ name }) => name), names);
        assert.deepEqual(await commandList(candidate, [], flags), expected);
    }
    const resourceInvocation = async (file, prefix, mode, flags, message, expanded) => {
        requests.length = 0;
        const rpc = mode === "rpc";
        const args = [...prefix, ...modelArgs, "--no-session", "--no-extensions", ...flags,
            ...(rpc ? ["--mode", "rpc"] : ["-p", message])];
        const result = rpc ? await new Promise((resolve, reject) => {
            const pending = exec(file, args, { ...options, cwd: commandsProject });
            createInterface({ input: pending.child.stdout }).on("line", (line) => {
                const record = JSON.parse(line);
                if (record.type === "agent_settled" || record.success === false) pending.child.stdin.end();
            });
            pending.child.stdin.write(JSON.stringify({ id: "invoke", type: "prompt", message }) + "\n");
            pending.then(resolve, reject);
        }) : await execute(file, args, { ...options, cwd: commandsProject });
        assert.equal(requests.length, 1, `${mode}: ${message}\n${result.stdout}${result.stderr}`);
        assert.equal(requests[0].body.messages.at(-1).content[0].text, expanded);
        return normalize(result);
    };
    for (const [mode, flags, message, expanded] of [
        ["rpc", ["--approve"], "/fixture-prompt \"two words\"", "Project body two words"],
        ["rpc", ["--no-approve"], "/fixture-prompt untouched", "/fixture-prompt untouched"],
        ["print", ["--approve"], "/skill:fixture-skill detail",
            `<skill name="fixture-skill" location="${join(userSkills, "SKILL.md")}">\nReferences are relative to ${userSkills}.\n\nUser body\n</skill>\n\ndetail`],
        ["print", ["--no-prompt-templates", "--prompt-template", extraPrompt], "/extra", "Extra body"],
    ]) {
        const expected = await resourceInvocation(process.execPath, [upstream], mode, flags, message, expanded);
        assert.deepEqual(await resourceInvocation(candidate, [], mode, flags, message, expanded), expected);
    }
    await rm(join(agent, "skills"), { recursive: true, force: true });
    const journalReplay = async (file, prefix, directory, flags) => {
        await rm(directory, { recursive: true, force: true });
        const idle = await execute(file, [...prefix, ...modelArgs, ...flags, "--mode", "rpc"], options);
        assert.deepEqual(idle, { stdout: "", stderr: "" });
        assert.deepEqual(await readdir(directory).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return [];
        }), []);
        const start = await execute(file, [...prefix, ...modelArgs, ...flags, "--mode", "json", "first prompt"], options);
        const [name, ...extra] = await readdir(directory);
        assert.equal(extra.length, 0);
        const header = JSON.parse(start.stdout.split("\n")[0]);
        assert.equal(name, `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
        const continued = await execute(file, [...prefix, ...flags, "--continue", "--no-tools", "--thinking", "off", "--mode", "json", "second prompt"], options);
        assert.deepEqual(await readdir(directory), [name]);
        assert.deepEqual(JSON.parse(continued.stdout.split("\n")[0]), header);
        const entries = (await readFile(join(directory, name), "utf8")).trimEnd().split("\n").map(JSON.parse);
        assert.ok(entries.some((entry) => entry.type === "model_change" && entry.modelId === "demo"));
        assert.deepEqual(entries.filter(({ type, message }) => type === "message" && message.role === "user")
            .map(({ message }) => message.content[0].text), ["first prompt", "second prompt"]);
        return [normalize(start), normalize(continued)];
    };
    for (const [directory, flags] of [[defaultDir, []], [configuredDir, ["--session-dir", configuredDir]]]) {
        const expected = await journalReplay(process.execPath, [upstream], directory, flags);
        const actual = await journalReplay(candidate, [], directory, flags);
        assert.deepEqual(actual, expected, "Default session creation and --continue");
    }
    const otherProject = join(work, "other-project");
    const otherSession = join(otherProject, "session.jsonl");
    await mkdir(otherProject);
    await writeFile(join(otherProject, "fixture.txt"), "cross-project file");
    const crossProjectReplay = async (file, prefix) => {
        const header = { ...sessionHeader, cwd: otherProject };
        await writeFile(otherSession, JSON.stringify(header) + "\n");
        requests.length = 0;
        const result = await execute(file, [...prefix, "--session", otherSession,
            "--model", "mock-openai/demo", "--tools", "read", "--thinking", "off", "-p", "read fixture"], options);
        assert.equal(requests.length, 2);
        assert.equal(requests[1].body.messages.at(-1).content, "cross-project file");
        assert.deepEqual(JSON.parse((await readFile(otherSession, "utf8")).split("\n")[0]), header);
        return { result, messages: requests[0].body.messages };
    };
    const expectedCrossProject = await crossProjectReplay(process.execPath, [upstream]);
    const actualCrossProject = await crossProjectReplay(candidate, []);
    assert.deepEqual(actualCrossProject, expectedCrossProject, "Restore session in its stored project");
    await writeFile(otherSession, JSON.stringify({ ...sessionHeader, cwd: join(otherProject, "missing") }) + "\n");
    const missingCwd = async (file, prefix) => {
        let failure;
        try { await execute(file, [...prefix, "--session", otherSession, "-p", "hello"], options); }
        catch (error) { failure = error; }
        assert.equal(failure?.code, 1);
        return { stdout: failure.stdout, stderr: failure.stderr };
    };
    assert.deepEqual(await missingCwd(candidate, []), await missingCwd(process.execPath, [upstream]));
    const source = await readFile(sessionPath, "utf8");
    const byId = async (file, prefix) => {
        const local = join(defaultDir, "prefix-local.jsonl");
        const remoteDir = join(agent, "sessions", "--remote-fixture--");
        const remote = join(remoteDir, "remote.jsonl");
        const custom = join(work, "forks");
        await mkdir(remoteDir, { recursive: true });
        await writeFile(local, source.replace('"saved-session"', '"local-session-id"'));
        await writeFile(remote, source.replace('"saved-session"', '"remote-session-id"').replace(JSON.stringify(work), JSON.stringify(otherProject)));
        try {
            const flags = ["--no-tools", "--thinking", "off", "-p", "hello"];
            const restored = await execute(file, [...prefix, "--session", "local-sess", ...flags], options);
            const decline = await execute(file, [...prefix, "--session", "remote-session-id", ...flags], options, "n\n");
            const accepted = await execute(file, [...prefix, "--session", "remote-sess", "--no-tools", "--thinking", "off", "--mode", "rpc"], options, "yes\n");
            const forkFiles = (await readdir(defaultDir)).filter((name) => name !== "prefix-local.jsonl");
            const fork = (await Promise.all(forkFiles.map((name) => readFile(join(defaultDir, name), "utf8"))))
                .map((content) => JSON.parse(content.split("\n")[0])).find(({ parentSession }) => parentSession === remote);
            assert.equal(fork?.cwd, work);
            await rm(join(defaultDir, `${fork.timestamp.replace(/[:.]/g, "-")}_${fork.id}.jsonl`));
            const cloned = await execute(file, [...prefix, "--fork", remote, "--session-dir", custom,
                "--session-id", "explicit-fork", ...flags], options);
            const [forkName] = await readdir(custom);
            const [header, ...entries] = (await readFile(join(custom, forkName), "utf8")).trimEnd().split("\n").map(JSON.parse);
            assert.equal(header.id, "explicit-fork");
            assert.equal(header.cwd, work);
            assert.equal(header.parentSession, remote);
            assert.deepEqual(entries.slice(0, 2), source.trimEnd().split("\n").slice(1, 3).map(JSON.parse));
            return [restored, decline, accepted, cloned];
        } finally {
            await Promise.all([rm(local), rm(remoteDir, { recursive: true, force: true }), rm(custom, { recursive: true, force: true })]);
        }
    };
    assert.deepEqual(await byId(candidate, []), await byId(process.execPath, [upstream]), "Local prefix and global ID session selection");
    requests.length = 0;
    const parent = join(work, "parent");
    const project = join(parent, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(agent, "AGENTS.md"), "\uFEFFglobal instructions");
    await symlink(join(agent, "AGENTS.md"), join(parent, "AGENTS.md"));
    await writeFile(join(project, "AGENTS.md"), "shadowed instructions");
    await writeFile(join(project, "AGENTS.override.md"), "project instructions");
    const contextArgs = ["--model", "mock-openai/demo", "--no-session", "--no-tools", "--thinking", "off", "--mode", "json", "hello"];
    for (const disabled of [false, true]) {
        const args = disabled ? ["-nc", ...contextArgs] : contextArgs;
        const contextOptions = { ...options, cwd: project };
        const expected = await execute(process.execPath, [upstream, ...args], contextOptions);
        const actual = await execute(candidate, args, contextOptions);
        assert.deepEqual(normalize(actual), normalize(expected), "context file differential");
        const system = requests.at(-1).body.messages[0].content;
        assert.equal(system.includes("project instructions"), !disabled);
        assert.equal(system.includes("global instructions"), !disabled);
        assert.equal(system.includes("shadowed instructions"), false);
        assert.equal(system.split("global instructions").length, disabled ? 1 : 2);
    }
    requests.length = 0;
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
        ...providers,
        "opencode-go": { baseUrl, api: "openai-responses", apiKey: "$FIXTURE_KEY",
            headers: { "X-Provider": "$FIXTURE_KEY" }, models: [{ id: "demo" }] },
    } }));
    const routedArgs = ["--model", "opencode-go/demo", "--no-session", "-p", "hello"];
    const routed = [await execute(process.execPath, [upstream, ...routedArgs], options), await execute(candidate, routedArgs, options)];
    assert.equal(routed[0].stdout, "héllo\n");
    assert.deepEqual(routed[1], routed[0]);
    assert.equal(requests.length, 2);
    const [routedExpected, routedActual] = requests.splice(0).map(({ path, headers, body }) => {
        const session = headers["x-opencode-session"];
        assert.match(session, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
        const kept = ["authorization", "x-provider", "x-opencode-client", "session-id", "x-client-request-id", "content-type", "accept"];
        return JSON.parse(JSON.stringify({ path, headers: Object.fromEntries(kept.map((name) => [name, headers[name]])), body })
            .replaceAll(session, "<session>"));
    });
    assert.equal(routedExpected.body.tools.length, 4);
    assert.deepEqual(routedActual, routedExpected);
    console.log("Release parity: OpenAI-compatible and Anthropic text, JSONL events, sequential RPC and active request abort; native read tool round trips; Bash RPC and cancellation; manual RPC compaction; JSONL journal creation, resume, partial IDs, cross-project restore and fork; Responses SSE fixture passed");
    const projectExt = join(work, ".pi", "extensions");
    const globalExt = join(agent, "extensions");
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers }));
    const bundle = join(globalExt, "fixture-package");
    await mkdir(projectExt, { recursive: true });
    await mkdir(bundle, { recursive: true });
    const marker = (name) => `export default pi => pi.on("session_start", () => pi.appendEntry("discovery", "${name}"));`;
    await writeFile(join(projectExt, "local.js"), marker("project"));
    await writeFile(join(bundle, "package.json"), JSON.stringify({ pi: { extensions: ["selected.js"] } }));
    await writeFile(join(bundle, "selected.js"), marker("global"));
    await writeFile(join(bundle, "index.js"), marker("not-selected"));
    const flags = ["--mode", "rpc", "--model", "mock-openai/demo", "--no-session", "--no-tools"];
    const markers = async (...extra) => {
        const { stdout } = await execute(candidate, [...flags, ...extra], { ...options, cwd: work },
            JSON.stringify({ type: "get_entries" }) + "\n");
        return stdout.trim().split("\n").map(JSON.parse).filter(({ entry }) => entry?.customType === "discovery")
            .map(({ entry }) => entry.data);
    };
    assert.deepEqual(await markers("--no-approve"), ["global"]);
    assert.deepEqual(await markers("--approve"), ["project", "global"]);
    assert.deepEqual(await markers("--no-extensions", "--extension", bundle, "--approve"), ["global"]);
    assert.deepEqual(await markers("--extension", bundle, "--no-approve"), ["global"]);
    console.log("Extension discovery: trust, manifest entries, explicit overrides, and canonical deduplication passed");
    const globalThemes = join(agent, "themes");
    const projectThemes = join(work, ".pi", "themes");
    const explicitThemes = join(work, "explicit-themes");
    const customTheme = (color) => JSON.stringify({ name: "export-fixture", colors: {},
        vars: { blank: color }, export: { pageBg: "blank" } });
    await Promise.all([globalThemes, projectThemes, explicitThemes].map((path) => mkdir(path, { recursive: true })));
    await Promise.all([
        writeFile(join(agent, "settings.json"), JSON.stringify({ theme: "export-fixture" })),
        writeFile(join(globalThemes, "global.json"), customTheme("#112233")),
        writeFile(join(projectThemes, "project.json"), customTheme("#445566")),
        writeFile(join(explicitThemes, "explicit.json"), customTheme("#778899")),
    ]);
    const exportTheme = async (expected, ...extra) => {
        const outputPath = join(work, `theme-${expected.replace(/\W+/g, "")}.html`);
        const { stdout } = await execute(candidate, [...modelArgs, "--mode", "rpc", "--session", sessionPath,
            "--no-extensions", ...extra], options, JSON.stringify({ type: "export_html", outputPath }) + "\n");
        const exported = stdout.trim().split("\n").map(JSON.parse).find(({ command }) => command === "export_html");
        assert.equal(exported?.data?.path, outputPath);
        assert.ok((await readFile(outputPath, "utf8")).includes(`--exportPageBg: ${expected};`));
    };
    await exportTheme("#112233", "--no-approve");
    await exportTheme("#445566", "--approve");
    await exportTheme("rgb(0, 0, 0)", "--approve", "--no-themes");
    await exportTheme("#778899", "--approve", "--no-themes", "--theme", "explicit-themes");
    console.log("Native theme export: declared names, trust, explicit paths, and fallback passed");
    const exportSource = await readFile(sessionPath, "utf8");
    for (const output of [[], ["explicit-export.html"]]) {
        const cliExportArgs = ["--export", "resume.jsonl", ...output];
        const expected = await execute(process.execPath, [upstream, ...cliExportArgs], options);
        const actual = await execute(candidate, cliExportArgs, options);
        assert.deepEqual(actual, expected);
        const html = await readFile(join(work, output[0] ?? "pi-session-resume.html"), "utf8");
        const data = /<script id="session-data" type="application\/json">([^<]*)<\/script>/.exec(html)?.[1] ?? "";
        const exported = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
        assert.ok(exported.entries.some(({ message }) => message?.role === "user" && JSON.stringify(message.content).includes("previous prompt")));
    }
    await assert.rejects(execute(candidate, ["--export", "missing.jsonl"], options), {
        code: 1, stderr: `Error: File not found: ${join(work, "missing.jsonl")}\n`,
    });
    assert.equal(await readFile(sessionPath, "utf8"), exportSource);
    console.log("Native CLI export: default and explicit paths, saved transcript, and missing input passed");
    const lifecycleFile = join(work, "print-lifecycle.ts");
    await writeFile(lifecycleFile, `export default function(pi: {
        on(type: string, handler: (event: { reason: string }) => void): void;
        appendEntry(type: string, data: string): void;
    }) {
        pi.on("session_start", event => pi.appendEntry("print-startup", event.reason));
    }`);
    const lifecycleArgs = [...modelArgs, "--no-session", "--no-extensions", "--extension", lifecycleFile];
    const printJson = await execute(candidate, [...lifecycleArgs, "--mode", "json", "hello"], options);
    const printEvents = printJson.stdout.trim().split("\n").map(JSON.parse);
    assert.equal(printEvents[0]?.type, "session");
    assert.equal(printEvents[1]?.type, "entry_appended");
    assert.equal(printEvents[1]?.entry?.customType, "print-startup");
    assert.equal(printEvents[1]?.entry?.data, "startup");
    const printText = await execute(candidate, [...lifecycleArgs, "-p", "hello"], options);
    assert.equal(printText.stdout, "héllo\n");
    console.log("Native print extensions: JSON startup entries and clean text output passed");
    const bashExtension = join(work, "bash-operations.ts");
    await writeFile(bashExtension, `
        export default (pi: { on: Function }) => pi.on("user_bash", ({ cwd }: { cwd: string }) => ({
            operations: { async exec(command: string, directory: string,
                { onData, signal }: { onData: (data: Uint8Array) => void; signal: { aborted: boolean } }) {
                if (cwd !== directory || signal.aborted) throw new Error("invalid bash options");
                if (command.endsWith("failed")) throw new Error("fixture operation failed");
                if (command.endsWith("cancelled")) {
                    onData(new Uint8Array([0x6f, 0x6b]));
                    const deadline = Date.now() + 250;
                    while (Date.now() < deadline) {}
                    return { exitCode: 7 };
                }
                onData(new Uint8Array([0, 0x1b, 0x5b, 0x33, 0]).subarray(1, 4));
                await Promise.resolve();
                onData(new Uint8Array([0x31, 0x6d, 0xc3]));
                onData(new Uint8Array([0xa9]));
                return { exitCode: 7 };
            } },
        }));
    `);
    const bashCommands = [
        { id: "ops", type: "bash", command: "touch unexpected-success" },
        { id: "failed", type: "bash", command: "touch unexpected-failed" },
        { id: "messages", type: "get_messages" },
    ];
    const bashOperations = await execute(candidate, [...modelArgs, "--mode", "rpc", "--no-session",
        "--no-extensions", "--extension", bashExtension], options,
        bashCommands.map((command) => JSON.stringify(command)).join("\n") + "\n");
    const operationEvents = bashOperations.stdout.trim().split("\n").map(JSON.parse);
    assert.deepEqual(operationEvents.filter(({ type }) => type === "bash_execution_update").map(({ delta }) => delta), ["é"]);
    const operationReplies = new Map(operationEvents.filter(({ type }) => type === "response").map((event) => [event.id, event]));
    assert.deepEqual(operationReplies.get("ops").data, { output: "é", exitCode: 7, cancelled: false, truncated: false });
    assert.equal(operationReplies.get("failed").success, false);
    assert.match(operationReplies.get("failed").error, /fixture operation failed/);
    const operationMessages = operationReplies.get("messages").data.messages;
    assert.equal(operationMessages.length, 1);
    assert.equal(operationMessages[0].output, "é");
    assert.ok(!(await readdir(work)).some((name) => name.startsWith("unexpected-")));
    console.log("Native extension Bash operations: streamed bytes, completion, transcript, and failure without local execution passed");
    const operationArgs = [...modelArgs, "--mode", "rpc", "--no-session", "--no-extensions", "--extension", bashExtension];
    const cancelOperation = async (file, prefix) => {
        const child = spawn(file, [...prefix, ...operationArgs], options);
        const done = new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("close", resolve);
        });
        const send = (request) => child.stdin.write(JSON.stringify(request) + "\n");
        const lines = createInterface({ input: child.stdout });
        const replies = new Map();
        lines.on("line", (line) => {
            const record = JSON.parse(line);
            if (record.type === "bash_execution_update" && record.id === "cancelled") {
                send({ id: "abort", type: "abort_bash" });
            } else if (record.type === "response") {
                replies.set(record.id, record);
                if (record.id === "cancelled") child.stdin.end();
            }
        });
        send({ id: "cancelled", type: "bash", command: "touch unexpected-cancelled" });
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
        try { assert.equal(await done, 0); } finally { clearTimeout(timer); }
        assert.equal(replies.get("abort")?.success, true);
        assert.deepEqual(replies.get("cancelled")?.data, { output: "ok", cancelled: true, truncated: false });
    };
    await cancelOperation(candidate, []);
    assert.ok(!(await readdir(work)).includes("unexpected-cancelled"));
    console.log("Native extension Bash operations: abort_bash preserves partial output even when the operation returns an exit code");
    const stdioFixture = join(work, "mcp-stdio-fixture.mjs");
    await mkdir(join(work, "mcp-cwd"));
    await writeFile(stdioFixture, `import { createInterface } from "node:readline";
        if (!process.cwd().endsWith("/mcp-cwd") || process.env.FIXTURE_KEY !== "child-fixture" ||
            process.env.NO_COLOR !== "1") process.exit(1);
        let listed = false;
        for await (const line of createInterface({ input: process.stdin })) {
            const request = JSON.parse(line);
            if (request.id === undefined) continue;
            if (request.method === "tools/list") listed = true;
            if (request.method === "tools/call" && !listed) {
                console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Expected discovery first" } }));
                continue;
            }
            const result = request.method === "initialize"
                ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
                : request.method === "tools/list"
                    ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
                    : { content: [{ type: "text", text: "stdio:" + request.params.arguments.value }] };
            console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
        }`);
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        http: { url: origin + "/mcp-fixture", exposure: "direct", headers: { Authorization: "Bearer ${FIXTURE_KEY}" } },
        stdio: { command: process.execPath, args: [stdioFixture], exposure: "direct",
            cwd: "mcp-cwd", env: { FIXTURE_KEY: "child-${FIXTURE_KEY}" } },
    } }));
    const mcpArgs = ["--model", "mock-openai/demo", "--no-builtin-tools", "--no-session", "-p"];
    for (const transport of ["http", "stdio"]) {
        const start = requests.length;
        const startMcp = mcpRequests.length;
        const result = await execute(candidate, [...mcpArgs, `MCP fixture ${transport}`], options);
        assert.equal(result.stdout, "héllo\n");
        const [first, second] = requests.slice(start);
        assert.deepEqual(first.body.tools.map(({ function: tool }) => tool.name), ["mcp__http__echo", "mcp__stdio__echo"]);
        assert.deepEqual(second.body.messages.at(-1).content, `${transport}:sample`);
        assert.deepEqual(mcpRequests.slice(startMcp), [
            { method: "initialize", session: undefined },
            { method: "notifications/initialized", session: "fixture-session" },
            { method: "tools/list", session: "fixture-session" },
            ...(transport === "http" ? [{ method: "tools/call", session: "fixture-session" }] : []),
            { method: "DELETE", session: "fixture-session" },
        ]);
    }
    assert.ok(mcpRequests.some(({ method, session }) => method === "tools/call" && session === "fixture-session"));
    const demotedFixture = join(work, "mcp-demoted-fixture.mjs");
    await writeFile(demotedFixture, (await readFile(stdioFixture, "utf8"))
        .replace('name: "echo", inputSchema: { type: "object" }', 'name: "echo", inputSchema: { type: "object", properties: { "$value": {} } }'));
    const mcpConfig = join(agent, "mcp.json");
    const previousMcpConfig = await readFile(mcpConfig, "utf8");
    const demotedConfig = JSON.parse(previousMcpConfig);
    demotedConfig.mcpServers.stdio.args = [demotedFixture];
    await writeFile(mcpConfig, JSON.stringify(demotedConfig));
    const demotedRun = async (command, prefix) => {
        const result = await execute(command, [...prefix, ...mcpArgs, "hello"], options);
        const { messages, tools } = requests.at(-1).body;
        return { ...result, messages, tools: tools.map(({ function: tool }) => tool.name) };
    };
    const demoted = await demotedRun(candidate, []);
    assert.deepEqual(demoted, await demotedRun(process.execPath, [upstream]));
    assert.deepEqual(demoted.tools, ["mcp__http__echo", "codemode"]);
    await writeFile(mcpConfig, previousMcpConfig);
    console.log("Native MCP schema demotion: provider-incompatible tool left to codemode, as in Pi");
    const settingsPath = join(agent, "settings.json");
    const previousMcpSettings = await readFile(settingsPath, "utf8");
    try {
        await writeFile(settingsPath, JSON.stringify({ codemode: { mode: "only" } }));
        // Requests leave the tool out as soon as the prompt describes it, which is from the second prompt on.
        const only = async (command, prefix) => {
            const start = requests.length;
            await execute(command, [...prefix, "--tools", "codemode,mcp__http__echo", ...mcpArgs, "hello", "hello"], options);
            return requests.slice(start).map(({ body: { messages, tools } }) => ({
                system: messages.find(({ role }) => role === "system").content, tools: tools.map(({ function: tool }) => tool.name),
            }));
        };
        assert.deepEqual(await only(candidate, []), await only(process.execPath, [upstream]));
        const { body } = requests.at(-1);
        assert.deepEqual(body.tools.map(({ function: tool }) => tool.name), ["codemode"]);
        assert.match(body.messages.find(({ role }) => role === "system").content, /### `mcp__http__echo`/);
    } finally {
        await writeFile(settingsPath, previousMcpSettings);
    }
    console.log("Native MCP codemode-only: direct tool documented in the system prompt and omitted from provider declarations");
    await execute(candidate, ["--tools", "mcp__*__echo", "--exclude-tools", "mcp__stdio__*", ...mcpArgs, "hello"], options);
    assert.deepEqual(requests.at(-1).body.tools.map(({ function: tool }) => tool.name), ["mcp__http__echo"]);
    const beforeNoTools = mcpRequests.length;
    await execute(candidate, ["--no-tools", ...mcpArgs, "hello"], options);
    assert.ok(!requests.at(-1).body.tools?.length);
    assert.deepEqual(mcpRequests.slice(beforeNoTools).map(({ method }) => method), [
        "initialize", "notifications/initialized", "tools/list", "DELETE",
    ]);
    const beforeDisabled = mcpRequests.length;
    await execute(candidate, ["--no-mcp", ...mcpArgs, "MCP fixture http"], options);
    assert.equal(mcpRequests.length, beforeDisabled);
    assert.ok(!requests.at(-1).body.tools?.length);
    console.log("Native direct MCP: authenticated HTTP handles JSON and open SSE replies; configured stdio reuses its process; --no-mcp disables connections");
    const changingFixture = join(work, "mcp-changing-fixture.mjs");
    await writeFile(changingFixture, `import { appendFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        let lists = 0;
        const prompt = process.argv[2] === "prompt";
        const change = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
        for await (const line of createInterface({ input: process.stdin })) {
            const { id, method } = JSON.parse(line);
            if (id === undefined) continue;
            if (method === "tools/list") appendFileSync(process.argv[1] + ".lists", "list ");
            const result = method === "initialize"
                ? { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "changing", version: "1" } }
                : method === "tools/call" ? { content: [{ type: "text", text: "done" }] }
                    : { tools: ++lists === 2 ? [] : [{ name: "echo", inputSchema: { type: "object" } }] };
            const reply = { jsonrpc: "2.0", id, result };
            const records = prompt ? method === "tools/call" ? [change, reply] : [reply]
                : method !== "tools/list" ? [reply] : lists === 1 ? [reply, change]
                : lists === 2 ? [change, reply] : [reply];
            process.stdout.write(records.map((record) => JSON.stringify(record) + "\\n").join(""));
        }`);
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        changing: { command: process.execPath, args: [changingFixture], exposure: "direct" },
    } }));
    const changing = spawn(candidate, ["--mode", "rpc", "--tools", "mcp__*", ...mcpArgs.filter((arg) => arg !== "-p")], { ...options, stdio: ["pipe", "pipe", "inherit"] });
    const answers = createInterface({ input: changing.stdout })[Symbol.asyncIterator]();
    const catalog = async () => {
        changing.stdin.write('{"type":"get_tools"}\n');
        for (;;) {
            const event = JSON.parse((await answers.next()).value);
            if (event.command === "get_tools") return event.data;
        }
    };
    const lists = async () => (await readFile(`${changingFixture}.lists`, "utf8").catch(() => "")).trim().split(" ").length;
    let tools = await catalog();
    for (let tries = 0; tries < 100 && (await lists() < 3 || !tools.all.length); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        tools = await catalog();
    }
    changing.stdin.end();
    // The first list, the withdrawn tool, and the tool again.
    assert.equal(await lists(), 3);
    assert.deepEqual([tools.all, tools.active], [["mcp__changing__echo"], ["mcp__changing__echo"]]);
    console.log("Native MCP stdio list changes: withdrawn and restored tools appear in RPC catalogs");
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        changing: { command: process.execPath, args: [changingFixture, "prompt"], exposure: "codemode" },
    } }));
    const withdrawn = async (command, prefix) => {
        const start = requests.length;
        await execute(command, [...prefix, "--tools", "codemode", ...mcpArgs, "MCP namespace withdrawal fixture", "hello", "hello again"], options);
        return requests.slice(start).map(({ body }) => body.messages[0].content);
    };
    const prompts = await withdrawn(candidate, []);
    assert.deepEqual(prompts, await withdrawn(process.execPath, [upstream]));
    assert.equal(prompts.length, 4);
    assert.match(prompts[1], /mcp__changing \(connecting/);
    assert.match(prompts[2], /mcp__changing \(codemode\)/);
    assert.doesNotMatch(prompts[2], /<codemode>/);
    console.log("Native MCP prompt updates: a withdrawn namespace leaves codemode's section on the next prompt, as in Pi");
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        http: { url: origin + "/mcp-fixture", exposure: "deferred", headers: { Authorization: "Bearer ${FIXTURE_KEY}" } },
    } }));
    const searchStart = requests.length;
    await execute(candidate, [...mcpArgs, "MCP tool search fixture"], options);
    const searchTurns = requests.slice(searchStart);
    assert.equal(searchTurns.length, 2);
    assert.ok(searchTurns[1].body.tools.some(({ function: definition }) => definition.name === "mcp__http__echo"));
    assert.match(searchTurns[1].body.messages.at(-1).content, /Loaded 1 tool/);
    console.log("Native MCP tool search: deferred tool declared on the next provider turn");
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        http: { url: origin + "/mcp-fixture", exposure: "codemode", description: "Fixture tools", headers: { Authorization: "Bearer ${FIXTURE_KEY}" } },
    } }));
    const codemodeMcpStart = mcpRequests.length;
    // The server connects in the background during the first prompts.
    const failure = await execute(candidate, ["--mode", "json", ...mcpArgs, "hello", "hello again", "MCP codemode failure fixture"], options);
    const system = requests.findLast(({ body }) => body.messages?.at(-1)?.content?.[0]?.text === "MCP codemode failure fixture")
        .body.messages.find(({ role }) => role === "system");
    const systemText = typeof system.content === "string" ? system.content : system.content[0].text;
    assert.match(systemText, /<codemode>\n[^\n]+\n- mcp__http: Fixture tools\n<\/codemode>/);
    assert.doesNotMatch(systemText, /<mcp_servers>/);
    const execution = failure.stdout.trim().split("\n").map((line) => JSON.parse(line))
        .find(({ type, toolName }) => type === "tool_execution_end" && toolName === "codemode");
    assert.equal(execution.isError, true);
    assert.match(execution.result.content[0].text, /^Script failed\n/);
    assert.match(execution.result.content[1].text, /^partial\n<console_output>\nlog\n<\/console_output>\nScript error:\nError: boom\n/);
    assert.match(execution.result.content[1].text, /codemode\.js:4/);
    assert.match(execution.result.content[1].text, /Tool calls made before the failure \(they are not undone\): mcp__http__echo \(ok\)/);
    const [{ durationMs, ...call }, ...others] = execution.result.details.calls;
    assert.ok(durationMs >= 0);
    assert.deepEqual([call, ...others], [
        { id: "codemode-fixture/1", name: "mcp__http__echo", args: '{"value":"sample"}', status: "ok" },
    ]);
    assert.equal(mcpRequests.slice(codemodeMcpStart).filter(({ method }) => method === "tools/call").length, 1);
    console.log("Native codemode failure: comparable and dotted tool names, missing-tool diagnostics, discovery, partial output, stack, and completed call passed");
    const oauthUrl = origin + "/mcp-oauth-fixture";
    const oauthPath = join(agent, "mcp-auth.json");
    const oauthKey = `mcp__http|${oauthUrl}`;
    await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
        http: { url: oauthUrl, exposure: "direct" },
    } }));
    const authState = { [oauthKey]: {
        serverUrl: oauthUrl,
        clientInformation: { client_id: "fixture-client", client_secret: "fixture-secret" },
        tokens: { token_type: "Bearer", access_token: "access-0", refresh_token: "refresh+0" },
        discovery: {
            authorizationServerUrl: origin,
            authorizationServerMetadata: { token_endpoint: origin + "/mcp-token-fixture" },
            resourceMetadata: { resource: oauthUrl },
        },
    } };
    await writeFile(oauthPath, JSON.stringify(authState), { mode: 0o600 });
    await execute(candidate, [...mcpArgs, "MCP fixture http"], options);
    assert.deepEqual(oauthRequests, ["initialize", "refresh", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
    const rotated = JSON.parse(await readFile(oauthPath, "utf8"));
    assert.equal(rotated[oauthKey].tokens.refresh_token, "refresh+1");
    assert.ok(rotated[oauthKey].tokensExpireAt > Date.now());
    assert.equal((await stat(oauthPath)).mode & 0o777, 0o600);
    rotated[oauthKey].tokensExpireAt = Date.now() - 1000;
    await writeFile(oauthPath, JSON.stringify(rotated));
    oauthRequests.length = 0;
    await execute(candidate, [...mcpArgs, "MCP fixture http"], options);
    assert.deepEqual(oauthRequests, ["refresh", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
    assert.equal(JSON.parse(await readFile(oauthPath, "utf8"))[oauthKey].tokens.refresh_token, "refresh+2");
    assert.deepEqual(oauthDeletes, ["Bearer access-1", "Bearer access-2"]);
    assert.equal(mcpRequests.at(-1).session, "fixture-session");
    console.log("Native MCP OAuth: loaded stored credentials, refreshed after HTTP 401 and before expiry, and persisted rotated tokens");
    console.log("Native MCP shutdown: terminated HTTP sessions with the last access token and without an OAuth refresh");
    const savedAuth = JSON.parse(await readFile(oauthPath, "utf8"));
    savedAuth[`mcp__other|${oauthUrl}`] = savedAuth[oauthKey];
    await writeFile(oauthPath, JSON.stringify(savedAuth));
    const logout = await execute(candidate, ["mcp", "logout", "http"], options);
    assert.equal(logout.stdout, 'Signed out of MCP server "http".\n');
    assert.deepEqual(Object.keys(JSON.parse(await readFile(oauthPath, "utf8"))), [`mcp__other|${oauthUrl}`]);
    const repeatedLogout = await execute(candidate, ["mcp", "logout", "http"], options);
    assert.equal(repeatedLogout.stdout, 'No stored credentials for MCP server "http".\n');
    console.log("Native MCP OAuth logout: removed only the named server's credentials");
    const extensionTool = join(work, "extension-tool.ts");
    await writeFile(extensionTool, `
        export default (pi: { on: Function; registerTool: Function }) => pi.on("session_start", () =>
            pi.registerTool({
                name: "fixture_tool", label: "Fixture", description: "Run a fixture",
                promptSnippet: "Run the native extension tool fixture",
                parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
                execute: async (id: string, { input }: { input: string }) =>
                    ({ content: [{ type: "text", text: id + ":" + input }], details: {} }),
            }));
    `);
    const start = requests.length;
    const extensionResult = await execute(candidate, ["--model", "mock-openai/demo", "--no-builtin-tools",
        "--no-session", "--no-mcp", "--no-extensions", "--extension", extensionTool, "-p", "extension tool fixture"], options);
    assert.equal(extensionResult.stdout, "héllo\n");
    const [extensionRequest, extensionReply] = requests.slice(start);
    assert.deepEqual(extensionRequest.body.tools.map(({ function: tool }) => tool.name), ["fixture_tool"]);
    assert.match(extensionRequest.body.messages[0].content, /Run the native extension tool fixture/);
    assert.equal(extensionReply.body.messages.at(-1).content, "extension-call:sample");
    console.log("Native extension tool: startup registration, provider declaration, and async callback result passed");
} finally {
    await new Promise((done) => server.close(done));
    await rm(work, { recursive: true, force: true });
}
