// Compares `pi mcp` with Pi's: what it prints, how it exits, and what it leaves in the mcp.json files.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pi = join(realpathSync(process.env.PI_ROOT ?? join(root, "../pi")), "packages/coding-agent/dist/cli.js");
const native = realpathSync(process.env.PI_CANDIDATE ?? join(root, "build/pi"));
const work = mkdtempSync(join(tmpdir(), "pi-mcp-cli-"));

const tools = [{ name: "search", inputSchema: { type: "object" } }, { name: "get_page", inputSchema: { type: "object" } }];
const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url.startsWith("/.well-known") || request.method !== "POST") { response.writeHead(404).end(); return; }
    if (request.url === "/locked" || (request.url === "/key" && request.headers.authorization !== "Bearer secret")) {
        response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
        return;
    }
    const { id, method } = JSON.parse(body);
    if (id === undefined) { response.writeHead(202).end(); return; }
    const plain = request.url === "/plain";
    const result = method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: plain ? {} : { tools: {}, resources: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools };
    const known = method === "initialize" || (method === "tools/list" && !plain);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, ...(known ? { result } : { error: { code: -32601, message: "Method not found" } }) }));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = (path) => `http://127.0.0.1:${server.address().port}${path}`;

const http = { url: "https://docs.example/mcp" };
const odd = {
    "bad name": http, "sse": { type: "sse", url: "https://x.example" }, "list": [], "none": {}, "both": { type: "stdio", url: "https://x.example" },
    "scheme": { url: "ftp://x.example" }, "junk": { url: "not a url" }, "headers": { ...http, headers: { a: 1 } }, "enabled": { ...http, enabled: "yes" },
    "protocol": { ...http, protocol: "1" }, "description": { ...http, description: 3 }, "timeout": { ...http, timeout: 0 }, "args": { command: "a", args: "b" },
    "env": { command: "a", env: [] }, "cwd": { command: "a", cwd: 1 }, "exposure": { ...http, exposure: "all" }, "tools": { ...http, toolExposure: [] },
    "tool": { command: "a", toolExposure: { x: "all" } }, "auth": { ...http, auth: {} }, "plain-auth": { url: "http://x.example", auth: { provider: "a" } },
    "oauth": { ...http, oauth: 1 }, "port": { ...http, oauth: { callbackPort: 0 } }, "half": { ...http, oauth: { callbackPort: 1.5 } },
    "far": { ...http, oauth: { callbackUrl: "http://x.example/callback" } }, "query": { ...http, oauth: { callbackUrl: "http://localhost/callback?a=b" } },
    "ports": { ...http, oauth: { callbackUrl: "http://localhost:1/callback", callbackPort: 2 } }, "client": { ...http, oauth: { clientName: " " } },
    "mode": { ...http, oauth: { clientRegistration: "x" } }, "cimd": { ...http, oauth: { clientRegistration: "cimd", clientId: "x" } },
    "cimd2": { ...http, oauth: { clientRegistration: "cimd", callbackUrl: "http://[::1]/callback" } },
    "cimd3": { ...http, oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/other" } },
    "meta": { ...http, oauth: { authServerMetadataUrl: "http://x.example" } }, "scope": { ...http, oauth: { scope: 1 } }, "id": { ...http, oauth: { clientId: 1 } },
    "secret": { ...http, oauth: { clientSecret: 1 } }, "a-b": { command: "a", enabled: false }, "a_b": { command: "a", enabled: false },
};
const off = { command: "npx", args: ["-y", "server"], enabled: false };
const live = {
    docs: { url: url("/docs"), toolExposure: { "get_*": "direct" }, exposure: "codemode-deferred" }, plain: { url: url("/plain"), exposure: "direct" },
    locked: { url: url("/locked") }, keyed: { url: url("/key"), headers: { Authorization: "Bearer secret" } }, off,
};
const cases = [
    { run: [["mcp"], ["mcp", "help"], ["mcp", "list", "-h"], ["mcp", "bogus"], ["mcp", "list"], ["mcp", "list", "--json"], ["mcp", "list", "x"], ["mcp", "list", "--all"]] },
    { run: [
        ["mcp", "add", "docs", "--url", "https://docs.example/mcp"], ["mcp", "add", "docs", "--url", "https://docs.example/v2", "--header", "X-A=1", "--header", "X-B=a=b", "--bearer-token-env-var", "TOKEN"],
        ["mcp", "add", "fs", "--env", "A=1", "--cwd", "/tmp", "--exposure", "direct", "--description", "Files", "--", "npx", "-y", "server", "--flag"], ["mcp", "add", "short", "npx", "--flag", "-l"],
        ["mcp", "add", "auth", "--url", "https://a.example", "--oauth-client-id", "id", "--oauth-client-secret", "$S", "--oauth-callback-port", "8080", "--exposure", "codemode-deferred"],
        ["mcp", "add", "reg", "--url", "https://a.example", "--oauth-client-name", "Me", "--oauth-client-registration", "dcr"],
        ["mcp", "add", "-l", "local", "--url", "https://a.example"], ["mcp", "remove", "local"], ["mcp", "remove", "docs", "--local"], ["mcp", "remove", "docs"], ["mcp", "remove", "docs"], ["mcp", "remove", "local", "-l"],
        ["mcp", "add"], ["mcp", "add", "x"], ["mcp", "add", "x", "--url"], ["mcp", "add", "x", "--url", "https://a.example", "--", "npx"], ["mcp", "add", "x", "--url", "https://a.example", "--env", "A=1"],
        ["mcp", "add", "x", "--header", "A=1", "--", "npx"], ["mcp", "add", "x", "--env", "A", "--", "npx"], ["mcp", "add", "x y", "--", "npx"], ["mcp", "add", "x", "--url", "nope"],
        ["mcp", "add", "x", "--url", "https://a.example", "--oauth-callback-port", "many"], ["mcp", "add", "x", "--url", "https://a.example", "--exposure", "all"], ["mcp", "add", "x", "--what"],
        ["mcp", "remove"], ["mcp", "remove", "a", "b"],
    ] },
    { files: { "agent/mcp.json": "{\n\t\"other\": [1, 2],\n\t\"mcpServers\": {\n\t\t\"a\": { \"command\": \"x\" }\n\t}\n}\n" }, run: [["mcp", "add", "b", "--", "y"], ["mcp", "remove", "a"]] },
    { files: { "agent/mcp.json": "{ nope" }, run: [["mcp", "list"], ["mcp", "add", "b", "--", "y"], ["mcp", "remove", "b"]] },
    { files: { "agent/mcp.json": "[]" }, run: [["mcp", "list"], ["mcp", "add", "b", "--", "y"]] },
    { files: { "agent/mcp.json": "{\"mcpServers\": 1}" }, run: [["mcp", "list", "--json"]] },
    { files: { "agent/mcp.json": { autoEnableCodemode: "x", mcpServers: odd } }, run: [["mcp", "list"], ["mcp", "list", "--json"]] },
    { files: { "agent/mcp.json": { mcpServers: live }, "project/.pi/mcp.json": { mcpServers: { local: off } } },
      run: [["mcp", "list"], ["mcp", "list", "--json"], ["mcp", "login", "dcs"], ["mcp", "login", "local"], ["mcp", "login", "keyed"], ["mcp", "login", "off"], ["mcp", "login", "docs"], ["mcp", "logout", "docs"], ["mcp", "logout", "docs", "-l"],
          ["mcp", "login"], ["mcp", "logout", "a", "b"], ["mcp", "login", "docs", "--timeout", "0"], ["mcp", "logout", "docs", "--timeout", "1"]] },
    { trusted: true, files: { "agent/mcp.json": { mcpServers: { ...live, provided: { url: url("/key"), auth: { provider: "openai" } } } },
        "project/.pi/mcp.json": { autoEnableCodemode: false, mcpServers: { local: off, docs: { enabled: false }, plain: { exposure: "deferred", url2: 1 }, keyed: { exposure: "direct", toolExposure: { search: "hidden" } },
            gone: { enabled: true }, own: { ...http, auth: { provider: "a" } }, "lock-ed": off } } },
      run: [["mcp", "list"], ["mcp", "list", "--json"], ["mcp", "logout", "local", "-l"], ["mcp", "login", "provided"], ["mcp", "logout", "locked", "-l"]] },
];

function run(program, args, cwd, agent) {
    return new Promise((done) => {
        const child = spawn(program[0], [...program.slice(1), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: process.env.PATH, HOME: agent, PI_CODING_AGENT_DIR: agent, NO_COLOR: "1", PI_OFFLINE: "1", OPENAI_API_KEY: "secret" } });
        const output = { stdout: "", stderr: "" };
        for (const stream of ["stdout", "stderr"]) child[stream].on("data", (chunk) => { output[stream] += chunk; });
        child.on("close", (code) => done({ code, ...output }));
    });
}

async function record(program, { files = {}, run: commands, trusted }, directory) {
    const [agent, project] = ["agent", "project"].map((name) => join(directory, name));
    for (const path of [agent, project]) mkdirSync(path, { recursive: true });
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(directory, path)), { recursive: true });
        writeFileSync(join(directory, path), typeof content === "string" ? content : JSON.stringify(content));
    }
    if (trusted) writeFileSync(join(agent, "trust.json"), JSON.stringify({ [realpathSync(project)]: true }));
    const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
    const steps = [];
    for (const args of commands) {
        const result = await run(program, args, project, agent);
        const step = { args, ...result, global: read(join(agent, "mcp.json")), local: read(join(project, ".pi/mcp.json")) };
        steps.push(JSON.stringify(step, null, 1).replaceAll(realpathSync(directory), "<root>").replaceAll(directory, "<root>"));
    }
    return steps;
}

let matched = 0;
let failed = 0;
try {
    const results = await Promise.all(cases.map(async (test, index) => Promise.all(
        [[process.execPath, pi], [native]].map((program, side) => record(program, test, join(work, `${index}-${side}`))))));
    for (const [expected, actual] of results) {
        expected.forEach((step, index) => {
            if (step === actual[index]) { matched++; return; }
            failed++;
            console.log(`Pi:     ${step}\nnative: ${actual[index]}\n`);
        });
    }
} finally {
    server.close();
    server.closeAllConnections();
    rmSync(work, { recursive: true, force: true });
}
console.log(`pi mcp: ${matched} commands match Pi, ${failed} differ`);
process.exitCode = failed ? 1 : 0;
