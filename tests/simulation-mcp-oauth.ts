import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { startOAuthMcpServer } from "./mcp-oauth-server.ts";
import { startRpc } from "./simulation-rpc-extension.ts";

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
        expect((await rpc.send({ type: "get_tools" })).data?.active).toContain("mcp__issues__whoami");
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
