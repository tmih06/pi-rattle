import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect } from "vitest";
import { startOAuthMcpServer } from "./mcp-oauth-server.ts";
import { startRpc } from "./simulation-rpc-extension.ts";

async function runNativeLogin(server: Awaited<ReturnType<typeof startOAuthMcpServer>>, agent: string, timeout: string, follow: boolean) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native OAuth fixture unavailable");
    const evidence = { operations: 0, replies: new Set<string>() };
    state.sessions.push(evidence);
    const child = spawn(binary, ["mcp", "login", "issues", "--timeout", timeout], {
        cwd: agent, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PATH: "/nonexistent" },
    });
    child.stdin.end();
    let stderr = "";
    const output: string[] = [];
    let browser: Promise<number> | undefined;
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    createInterface({ input: child.stdout }).on("line", (line) => {
        output.push(line);
        if (follow && line.startsWith(new URL("/authorize?", server.url).href)) {
            browser = fetch(line).then((response) => response.status, () => 0);
        }
    });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 8000);
    try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
        });
        if (browser) expect(await browser).toBe(200);
        if (exitCode !== null) {
            evidence.operations++;
            evidence.replies.add("cli.mcpLogin");
        }
        return { output, stderr, exitCode };
    } finally {
        clearTimeout(watchdog);
    }
}

export async function testNativeMcpLoginTimeout() {
    const server = await startOAuthMcpServer();
    const agent = await mkdtemp(join(tmpdir(), "pi-rattle-login-"));
    try {
        await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: server.url } } }));
        const unapproved = await runNativeLogin(server, agent, "0.5", false);
        expect(unapproved.exitCode).toBe(1);
        expect(unapproved.stderr).toContain("was cancelled or not completed within");
        server.stall.add("/.well-known/oauth-authorization-server");
        const stalled = await runNativeLogin(server, agent, "0.5", false);
        expect(stalled.exitCode).toBe(1);
        expect(stalled.stderr).toContain("was cancelled or not completed within");
        expect(server.stalled.map(({ path }) => path)).toContain("/.well-known/oauth-authorization-server");
    } finally {
        await server.close();
        await rm(agent, { recursive: true, force: true });
    }
}

export async function testNativeMcpCallbackPort() {
    const server = await startOAuthMcpServer();
    const agent = await mkdtemp(join(tmpdir(), "pi-rattle-login-"));
    try {
        const callbackUrl = "http://127.0.0.1/oauth/done";
        const configure = (callbackPort?: number) => writeFile(join(agent, "mcp.json"), JSON.stringify({
            mcpServers: { issues: { url: server.url, oauth: { callbackUrl, callbackPort } } },
        }));
        await configure();
        const automatic = await runNativeLogin(server, agent, "5", true);
        expect(automatic.exitCode, automatic.stderr).toBe(0);
        expect(automatic.output.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
        expect(server.authorizations[0].get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/done$/);
        await rm(join(agent, "mcp-auth.json"));
        const port = await new Promise<number>((resolve, reject) => {
            const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
                const address = probe.address();
                probe.close(() => address && typeof address !== "string" ? resolve(address.port) : reject(new Error("No port")));
            });
        });
        await configure(port);
        const fixed = await runNativeLogin(server, agent, "5", true);
        expect(fixed.exitCode, fixed.stderr).toBe(0);
        expect(fixed.output.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
        expect(server.authorizations[1].get("redirect_uri")).toBe(`http://127.0.0.1:${port}/oauth/done`);
    } finally {
        await server.close();
        await rm(agent, { recursive: true, force: true });
    }
}

export async function testNativeMcpRegisterClient() {
    const server = await startOAuthMcpServer();
    const agent = await mkdtemp(join(tmpdir(), "pi-rattle-login-"));
    try {
        const settings = (oauth?: object) => ({ mcpServers: { issues: { url: server.url, oauth } } });
        await writeFile(join(agent, "mcp.json"), JSON.stringify(settings({
            clientName: "Claude Code", scope: "issues:read", callbackUrl: "http://127.0.0.1/oauth/done",
        })));
        const login = await runNativeLogin(server, agent, "5", true);
        expect(login.exitCode, login.stderr).toBe(0);
        expect(login.output.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
        expect(server.registrations.map(({ client_name }) => client_name)).toEqual(["Claude Code"]);
        expect(server.authorizations[0].get("scope")).toBe("issues:read");
        expect(server.authorizations[0].get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/done$/);
        expect(JSON.parse(await readFile(join(agent, "mcp-auth.json"), "utf8"))[`mcp__issues|${server.url}`].tokens.access_token)
            .toBe("access-1");
        await rm(join(agent, "mcp-auth.json"));
        await writeFile(join(agent, "mcp.json"), JSON.stringify(settings()));
        const fallback = await runNativeLogin(server, agent, "5", true);
        expect(fallback.exitCode, fallback.stderr).toBe(0);
        expect(server.registrations.slice(1).map(({ client_name, application_type }) => ({ client_name, application_type })))
            .toEqual([{ client_name: "pi", application_type: "native" }]);
    } finally {
        await server.close();
        await rm(agent, { recursive: true, force: true });
    }
}

export async function testNativeMcpShutdown() {
    const server = await startOAuthMcpServer();
    try {
        const access = server.issueAccessToken();
        const authKey = `mcp__issues|${server.url}`;
        const discovery = {
            authorizationServerMetadata: { token_endpoint: new URL("/token", server.url).href },
        };
        const rpc = await startRpc({
            extension: false, toolArgs: [],
            async env(root) {
                const agent = join(root, "agent");
                await writeFile(join(agent, "mcp.json"), JSON.stringify({
                    mcpServers: { issues: { url: server.url, exposure: "direct" } },
                }));
                await writeFile(join(agent, "mcp-auth.json"), JSON.stringify({
                    [authKey]: { tokens: { access_token: access } },
                }), { mode: 0o600 });
                return {};
            },
        });
        await expect.poll(async () => (await rpc.send({ type: "get_tools" })).data?.active).toContain("mcp__issues__whoami");
        await writeFile(join(rpc.agent, "mcp-auth.json"), JSON.stringify({
            [authKey]: {
                clientInformation: { client_id: "fixture-client" }, discovery,
                tokens: { access_token: access, refresh_token: "refresh-1" },
                tokensExpireAt: Date.now() + 10_000,
            },
        }));
        server.stall.add("/token");
        const started = performance.now();
        await rpc.close();
        expect(performance.now() - started).toBeLessThan(2000);
        expect(server.stalled).toEqual([]);
        expect(server.deletes).toEqual([access]);
    } finally {
        await server.close();
    }
}

export async function testNativeMcpLoginNextTurn() {
    const server = await startOAuthMcpServer();
    try {
        const tool = "mcp__issues__whoami";
        const rpc = await startRpc({
            extension: false, toolArgs: [], toolCall: tool,
            async env(root) {
                await writeFile(join(root, "agent", "mcp.json"), JSON.stringify({
                    mcpServers: { issues: { url: server.url, exposure: "direct" } },
                }));
                return {};
            },
        });
        await expect.poll(() => server.log).toEqual(["401 none"]);
        expect((await rpc.send({ type: "get_tools" })).data?.active).not.toContain(tool);
        const login = await runNativeLogin(server, rpc.agent, "5", true);
        expect(login.exitCode, login.stderr).toBe(0);
        expect(login.output.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
        await rpc.promptOnce("whoami");
        const reply = await rpc.send({ type: "get_messages" });
        expect(reply.data?.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: "toolResult", content: [{ type: "text", text: "token access-1" }] }),
        ]));
        expect(server.log.at(-1)).toBe("call access-1");
        await rpc.close();
    } finally {
        await server.close();
    }
}
