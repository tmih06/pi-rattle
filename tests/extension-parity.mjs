// Runs the same extensions in Pi and in the port, in print, JSON and RPC mode, and compares all that comes out:
// events, session entries, replies, dialogs, and the requests that reach the provider.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cases } from "./extension-cases.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const candidate = resolve(process.env.PI_CANDIDATE ?? join(root, "build/pi"));
const pi = resolve(process.env.PI_ROOT ?? join(root, "../pi"));
const upstream = join(pi, "packages/coding-agent/dist/cli.js");
const examples = join(pi, "packages/coding-agent/examples/extensions");

const chunk = (delta, finish = null) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta, finish_reason: finish }] });

/** Answers each request with the next reply of the case: a text, tool calls, or the status of a refusal. */
async function serve(replies, requests) {
    const server = createServer(async (request, response) => {
        const parts = [];
        for await (const part of request) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts).toString());
        requests.push({ body, extra: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith("x-test"))) });
        const reply = replies[requests.length - 1] ?? "done";
        if (typeof reply === "number") {
            response.writeHead(reply, { "content-type": "application/json" });
            return response.end(JSON.stringify({ error: { message: "refused" } }));
        }
        response.writeHead(200, { "content-type": "text/event-stream", "x-test-reply": "yes" });
        const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
        if (typeof reply === "string") send(chunk({ role: "assistant", content: reply }));
        else reply.forEach(([name, args], index) => send(chunk({ tool_calls: [{ index, id: `call-${requests.length}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })));
        send(chunk({}, typeof reply === "string" ? "stop" : "tool_calls"));
        send({ ...chunk({}), choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
        response.end("data: [DONE]\n\n");
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    return server;
}

async function run(program, test) {
    const directory = await mkdtemp(join(tmpdir(), "pi-extension-"));
    const agent = join(directory, "agent");
    const project = join(directory, "project");
    await mkdir(join(agent, "extensions"), { recursive: true });
    await mkdir(project);
    const requests = [];
    const server = await serve(test.replies ?? [], requests);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: { api: "openai-completions", baseUrl: `${base}/v1`, apiKey: "key",
            models: [{ id: "demo", reasoning: true, contextWindow: 128000, maxTokens: 4096 }, { id: "other", contextWindow: 64000, maxTokens: 4096 }] } } }));
        await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "demo", ...test.settings }));
        for (const [name, content] of Object.entries(test.files ?? {})) {
            await mkdir(dirname(join(project, name)), { recursive: true });
            await writeFile(join(project, name), content);
        }
        const paths = [];
        for (const [index, source] of [test.extension ?? []].flat().entries()) {
            const path = join(directory, `own-${index}.ts`);
            await writeFile(path, source.replaceAll("$BASE", base));
            paths.push(path);
        }
        for (const name of test.examples ?? []) paths.push(join(examples, name));
        const mode = test.mode ?? "json";
        const args = [...(mode === "print" ? ["-p"] : ["--mode", mode]), ...paths.flatMap((path) => ["--extension", path]),
            ...(mode === "rpc" || test.args?.includes("--session-dir") ? [] : []), "--no-mcp", ...(test.args ?? [])];
        const [command, ...before] = program;
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AWS_") && !name.endsWith("_API_KEY")));
        const child = spawn(command, [...before, ...args], { cwd: project, env: { ...env, HOME: directory, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NO_COLOR: "1", SHELL: "/bin/bash",
            PI_PACKAGE_DIR: join(pi, "packages/coding-agent"), ...test.env } });
        const lines = [];
        let errors = "";
        let wake = () => {};
        child.stderr.setEncoding("utf8").on("data", (text) => { errors += text; });
        createInterface({ input: child.stdout }).on("line", (line) => { try { lines.push(JSON.parse(line)); } catch { lines.push(line); } wake(); });
        const closed = new Promise((done) => child.on("close", (code) => { done(code); }));
        const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
        if (mode === "rpc") {
            const until = (from, match) => new Promise((done, fail) => {
                const limit = setTimeout(() => fail(new Error(`${program.at(-1)} waits: ${JSON.stringify(lines.slice(-3))} ${errors}`)), 8000);
                wake = () => {
                    const at = lines.findIndex((line, index) => index >= from && match(line));
                    if (at >= 0) { clearTimeout(limit); wake = () => {}; done(at); }
                };
                wake();
            });
            let from = 0;
            for (const [index, step] of (test.steps ?? []).entries()) {
                if (step.until) { from = (await until(from, (line) => Object.entries(step.until).every(([name, value]) => line[name] === value))) + 1; continue; }
                if (step.answer) {
                    const at = await until(from, (line) => line.type === "extension_ui_request" && (step.method === undefined || line.method === step.method));
                    child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: lines[at].id, ...step.answer })}\n`);
                    from = at + 1;
                    continue;
                }
                const start = lines.length;
                const text = JSON.stringify(step).replaceAll("$PROJECT", project);
                child.stdin.write(`${JSON.stringify({ id: `step-${index}`, ...JSON.parse(text) })}\n`);
                if (!step.quiet) await until(start, (line) => line.type === "response" && line.id === `step-${index}`);
                from = start;
            }
        }
        child.stdin.end();
        const code = await closed;
        clearTimeout(timer);
        const files = {};
        for (const name of await readdir(project, { recursive: true })) {
            if (name.split("/").includes(".git")) continue;
            files[name] = await readFile(join(project, name), "utf8").catch(() => "(directory)");
        }
        return clean({ code, errors: errors.split("\n").map((line) => { try { return JSON.parse(line); } catch { return line; } }), lines, requests: test.requests === false ? requests.length : requests, files }, directory, base);
    } finally {
        server.closeAllConnections();
        server.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/** Replaces what differs between any two runs: ids by their order of appearance, times, and directories. */
function clean(value, directory, base) {
    const seen = new Map();
    const id = (text) => { if (!seen.has(text)) seen.set(text, `<id ${seen.size + 1}>`); return seen.get(text); };
    const text = (value) => value.replaceAll(directory, "<dir>").replace(/pi-extension-\w{6}/g, "<dir>").replaceAll(base, "<server>")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id)
        .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z/g, "<time>").replace(/\b1[789]\d{11}\b/g, "<ms>").replaceAll(pi, "<pi>");
    const walk = (value, name) => {
        if (typeof value === "string") return ["id", "parentId", "entryId", "firstKeptEntryId", "leafId", "targetId", "fromId", "newLeafId", "oldLeafId", "messageEntryId", "toolResultEntryIds"].includes(name) && /^[0-9a-f]{8}$/.test(value) ? id(value) : text(value);
        if (typeof value === "number") return ["timestamp", "durationMs", "duration", "ms", "wall_time_seconds"].includes(name) ? "<number>" : value;
        if (Array.isArray(value)) return value.map((item) => walk(item, name));
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [text(key), walk(item, key)]));
        return value;
    };
    return walk(value);
}

/** The commands of the llama.cpp extension that Pi brings along, which the port does not have. */
const ported = ({ name, source }) => name !== "llama" || source !== "extension";
/** Pi hands out the reply while it still grows, so that its usage and first content depend on when they are read. */
function comparable(line) {
    if (line.type === "message_update") { const { usage, ...rest } = line; return rest; }
    if (line.type === "message_start" && line.message.role === "assistant") return { ...line, message: { ...line.message, content: [] } };
    if (line.command === "get_commands") return { ...line, data: { commands: line.data.commands.filter(ported) } };
    return line;
}
/** Where two values differ. */
function differences(a, b, at = "") {
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b))
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => differences(a[key], b[key], `${at}.${key}`));
    if (typeof a === "string" && typeof b === "string" && a.length > 80) {
        let same = 0;
        while (a[same] === b[same]) same++;
        [a, b] = [a.slice(Math.max(0, same - 20)), b.slice(Math.max(0, same - 20))];
    }
    return [`${at}: ${String(JSON.stringify(a)).slice(0, 220)} | ${String(JSON.stringify(b)).slice(0, 220)}`];
}
const parsed = (line) => { const at = line.search(/[[{"]/); try { return { kind: line.slice(0, at), value: JSON.parse(line.slice(at)) }; } catch { return undefined; } };

const show = (result) => [`exit ${result.code}`, ...result.errors.map((line) => `stderr ${typeof line === "string" ? line : JSON.stringify(line)}`), ...result.lines.map((line) => `stdout ${JSON.stringify(comparable(line))}`),
    ...(Array.isArray(result.requests) ? result.requests.flatMap((request, index) => [`request ${index} ${JSON.stringify(request.extra)}`,
        ...Object.entries(request.body).flatMap(([name, value]) => name === "messages" || name === "tools" ? value.map((item) => `  ${name} ${JSON.stringify(item)}`) : [`  ${name} ${JSON.stringify(value)}`])])
        : [`requests ${result.requests}`]),
    ...Object.entries(result.files).map(([name, content]) => `file ${name} ${JSON.stringify(content)}`)];

const wanted = process.argv.slice(2);
const chosen = cases.filter(({ name }) => !wanted.length || wanted.some((part) => name.includes(part)));
let failed = 0;
async function check(test) {
    const [expected, actual] = (await Promise.all([run(["node", "--no-warnings", upstream], test), run([candidate], test)]
        .map((result) => result.then(show, (error) => [`failed ${error.message}`]))));
    const same = expected.length === actual.length && expected.every((line, at) => line === actual[at]) && !expected[0].startsWith("failed");
    if (same) return console.log(`Extensions matched: ${test.name}`);
    failed++;
    console.log(`Extensions differ: ${test.name}`);
    if (expected[0].startsWith("failed") || actual[0].startsWith("failed")) return console.log(`  Pi:     ${expected[0]}\n  Rattle: ${actual[0]}`);
    const counts = new Map();
    for (const line of actual) counts.set(line, (counts.get(line) ?? 0) + 1);
    const only = expected.filter((line) => { const left = counts.get(line) ?? 0; counts.set(line, left - 1); return left <= 0; });
    const extra = [...counts].flatMap(([line, count]) => (count > 0 ? Array(count).fill(line) : []));
    const limit = Number(process.env.PI_WIDTH ?? 300);
    for (const line of only) {
        const mine = parsed(line);
        const at = mine ? extra.findIndex((other) => { const theirs = parsed(other); return theirs?.kind === mine.kind && ["type", "role", "command", "toolName", "customType"].every((key) => theirs.value[key] === mine.value[key]); }) : -1;
        if (at < 0) { console.log(`  Pi:     ${line.slice(0, limit)}`); continue; }
        const [other] = extra.splice(at, 1);
        console.log(`  ${mine.kind}${mine.value.type ?? mine.value.role ?? ""} ${mine.value.command ?? ""}\n      ${differences(mine.value, parsed(other).value).slice(0, 12).join("\n      ")}`);
    }
    for (const line of extra) console.log(`  Rattle: ${line.slice(0, limit)}`);
    if (!only.length && !extra.length) {
        const at = expected.findIndex((line, index) => line !== actual[index]);
        console.log(`  order at line ${at}\n  Pi:     ${expected[at]?.slice(0, limit)}\n  Rattle: ${actual[at]?.slice(0, limit)}`);
    }
}
const queue = [...chosen];
await Promise.all([1, 2].map(async () => { while (queue.length) await check(queue.shift()); }));
if (failed) { console.log(`${failed} of ${chosen.length} cases differ`); process.exitCode = 1; }
