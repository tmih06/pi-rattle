import { createServer } from "node:http";
import { createServer as createSocketServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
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

export async function serveMcpStdioFixture(
    pair: { client: InMemoryTransport; server: InMemoryTransport },
    onInitialize: () => void,
) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("MCP server fixture used outside a test");
    await pair.server.start();
    await pair.client.start();
    const sockets = new Set<Socket>();
    const server = createSocketServer((socket) => {
        sockets.add(socket);
        const lines = createInterface({ input: socket });
        const remove = pair.client.onMessage((message) => socket.write(JSON.stringify(message) + "\n"));
        socket.on("close", () => { remove(); lines.close(); sockets.delete(socket); });
        socket.on("error", () => socket.destroy());
        lines.on("line", (line) => {
            const message = JSON.parse(line);
            if (message.method === "initialize") onInitialize();
            void pair.client.send(message).catch(() => socket.destroy());
        });
    });
    state.cleanups.push(async () => {
        for (const socket of sockets) socket.destroy();
        server.close();
        await pair.client.close();
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected MCP fixture port");
    return { command: process.execPath, args: ["-e", `
        const socket = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
        process.stdin.pipe(socket);
        socket.pipe(process.stdout);
        socket.on("end", () => process.stdin.pause());
    `, String(address.port)] };
}
