// Lets a scripted model call tools with loosely typed, wrong and broken arguments, in Pi and in the native build, and
// compares what the model reads back. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const upstream = resolve(process.env.PI_ROOT ?? "../pi", "packages/coding-agent/dist/cli.js");
const candidate = resolve(process.env.PI_CANDIDATE ?? "build/pi");
const calls = [
    ["read", { path: "a.txt", offset: "2", limit: null }],
    ["read", { path: "a.txt", limit: "two" }],
    ["read", { path: ["a.txt"], offset: 1.5 }],
    ["read", {}],
    ["read", []],
    ["bash", { command: "echo hi", timeout: "5" }],
    ["bash", { command: "echo hi", timeout: true }],
    ["edit", { path: "a.txt", oldText: "one", newText: "ONE" }],
    ["edit", { path: "a.txt", edits: JSON.stringify([{ oldText: "two", newText: "TWO" }]) }],
    ["edit", { path: "a.txt", edits: { oldText: "three", newText: "THREE" } }],
    ["edit", { path: "a.txt", edits: [{ oldText: "TWO" }, { oldText: 3, newText: false }] }],
    ["write", { path: "b.txt", content: 42 }],
    ["write", { path: "c.txt", content: { a: 1 }, "x/y~": 1 }],
    ["loose", { count: "3", tags: "one", level: "HIGH" }],
    ["loose", { count: 3.5, tags: [1, null], level: "low", extra: "é\"" }],
    ["loose", { renamed: 7, level: "low" }],
    ["loose", { fail: true }],
    ["loose", { count: 1, level: "low", run: "throw" }],
    ["missing", { a: 1 }],
    ["read", '{"path": "a.txt", "offset": 2'],
    ["read", '{"path": "a.txt"} trailing'],
    ["read", "nonsense"],
];
const extension = `
export default (pi) => pi.registerTool({
    name: "loose", label: "Loose", description: "Takes loose arguments",
    parameters: { type: "object", properties: {
        count: { type: "integer", minimum: 1 }, tags: { type: "array", items: { type: "string" } },
        level: { enum: ["low", "high"] }, run: { type: "string" },
    }, required: ["count", "level"], additionalProperties: false },
    prepareArguments: (args) => {
        if (args.fail) throw new Error("can't prepare");
        const { renamed, ...rest } = args;
        return renamed === undefined ? args : { count: renamed, ...rest };
    },
    execute: async (id, args) => {
        if (args.run === "throw") throw new Error("tool threw");
        return { content: [{ type: "text", text: JSON.stringify(args) }], details: {} };
    },
});
`;

const work = mkdtempSync(join(tmpdir(), "pi-rattle-arguments-"));
const requests = [];
const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { messages } = JSON.parse(text);
    requests.push(messages);
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
        id: "fixture", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const step = messages.filter((message) => message.role === "assistant").length;
    if (step < calls.length) {
        const [name, args] = calls[step];
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${step}`, type: "function",
            function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });
        chunk({}, "tool_calls");
    } else {
        chunk({ role: "assistant", content: "done" });
        chunk({}, "stop");
    }
    response.end("data: [DONE]\n\n");
});

try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const agent = join(work, "agent");
    mkdirSync(agent);
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture",
        models: [{ id: "demo", name: "Demo", contextWindow: 100000, maxTokens: 1000 }] } } }));
    const path = join(work, "loose.ts");
    writeFileSync(path, extension);
    const run = async (file, prefix) => {
        const cwd = join(work, "project");
        rmSync(cwd, { recursive: true, force: true });
        mkdirSync(cwd);
        writeFileSync(join(cwd, "a.txt"), "one\ntwo\nthree\n");
        requests.length = 0;
        const running = promisify(execFile)(file, [...prefix, "--model", "mock/demo", "--no-session", "--no-extensions", "--extension", path,
            "-p", "go"], { cwd, timeout: 60000, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" } });
        running.child.stdin.end();
        const { stdout } = await running;
        assert.equal(stdout, "done\n");
        const results = requests.at(-1).filter((message) => message.role === "tool").map((message) => message.content);
        return { results, files: ["a.txt", "b.txt"].map((name) => readFileSync(join(cwd, name), "utf8")) };
    };
    const expected = await run(process.execPath, [upstream]);
    const actual = await run(candidate, []);
    assert.equal(expected.results.length, calls.length);
    for (const [index, call] of calls.entries()) {
        assert.equal(actual.results[index], expected.results[index], `call ${index}: ${JSON.stringify(call)}`);
        if (process.env.SHOW) console.log(JSON.stringify(call), "->", expected.results[index]);
    }
    assert.deepEqual(actual.files, expected.files);
    console.log(`ok arguments: ${calls.length} tool calls`);
} finally {
    server.close();
    rmSync(work, { recursive: true });
}
