import { createServer } from "node:http";
import type { InMemoryTransport } from "@earendil-works/pi-mcp/testing";

export async function serveMcpFixture(
    pair: { client: InMemoryTransport; server: InMemoryTransport },
    onInitialize: () => void,
) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("MCP server fixture used outside a test");
    await pair.server.start();
    await pair.client.start();
    const http = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (message.method === "initialize") onInitialize();
        if (message.id === undefined) {
            await pair.client.send(message);
            response.writeHead(202).end();
            return;
        }
        const remove = pair.client.onMessage((reply) => {
            if (!("id" in reply) || reply.id !== message.id) return;
            remove();
            response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
        });
        response.once("close", remove);
        await pair.client.send(message);
    });
    state.cleanups.push(async () => {
        http.closeAllConnections();
        http.close();
        await pair.client.close();
    });
    await new Promise<void>((resolve, reject) => {
        http.once("error", reject);
        http.listen(0, "127.0.0.1", resolve);
    });
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Expected MCP fixture port");
    return `http://127.0.0.1:${address.port}/mcp`;
}
