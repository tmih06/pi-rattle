import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect } from "vitest";

type Record = { id?: string; type: string; message?: string; event?: string; success?: boolean; error?: string; entry?: Entry;
    data?: { entries?: Entry[]; sessionFile?: string; sessionId?: string; path?: string; value?: unknown; isError?: boolean; error?: string;
        messages?: unknown[]; output?: string; fullOutputPath?: string; content?: Array<{ type: string; text?: string }>;
        model?: { id?: string }; thinkingLevel?: string; all?: string[]; active?: string[]; systemPrompt?: string } };
type Entry = { id: string; type: string; customType?: string; data?: unknown; message?: { role: string } };
type Command = { id?: string; type: string; message?: string; sessionPath?: string; entryId?: string; outputPath?: string; code?: string;
    position?: "at"; command?: string; cwdOverride?: string; sessionless?: boolean; branch?: unknown[] };

export async function startRpc(options: { extension?: boolean | ((root: string) => Promise<string>); settings?: object;
    env?: (root: string) => Promise<NodeJS.ProcessEnv>;
    response?: string; toolCall?: string; replies?: string[]; models?: object; session?: "memory" | "custom"; defaultModel?: boolean; toolArgs?: string[] } = {}) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native release RPC fixture unavailable");
    const evidence = { operations: 0, replies: new Set<string>() };
    state.sessions.push(evidence);
    const root = await mkdtemp(join(tmpdir(), "pi-rattle-rpc-extension-"));
    const agent = join(root, "agent");
    const extension = join(root, "lifecycle.ts");
    const requests: Array<{ headers: IncomingHttpHeaders; body: { messages: Array<{ role: string }> } }> = [];
    const server = createServer(async (request, response) => {
        const body = [];
        for await (const chunk of request) body.push(chunk);
        const received = JSON.parse(Buffer.concat(body).toString());
        // "call:<tool>" and "call:<tool>:<arguments>" call that tool.
        const reply = options.replies?.[requests.length];
        requests.push({ headers: request.headers, body: received });
        const [, asked, given = "{}"] = /^call:([^:]+)(?::(.*))?$/.exec(reply ?? "") ?? [];
        const call = asked ??
            (options.toolCall && received.messages.at(-1)?.role === "user" ? options.toolCall : undefined);
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunks = [
            { id: "fixture", model: "demo", choices: [{ index: 0, delta: call
                ? { role: "assistant", tool_calls: [{ index: 0, id: "fixture-call", type: "function", function: { name: call, arguments: given } }] }
                : { role: "assistant", content: reply ?? options.response ?? "reply" } }] },
            { id: "fixture", model: "demo", choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
        ];
        for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.end("data: [DONE]\n\n");
    });
    state.cleanups.push(async () => {
        server.closeAllConnections();
        server.close();
        await rm(root, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture port");
    await mkdir(agent);
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
        api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: "offline-test", models: [{ id: "demo" }, { id: "other", reasoning: true }], ...options.models,
    } } }));
    if (options.settings || options.defaultModel) await writeFile(join(agent, "settings.json"), JSON.stringify({
        ...(options.defaultModel ? { defaultProvider: "fixture", defaultModel: "demo" } : {}), ...options.settings,
    }));
    const entryPath = typeof options.extension === "function" ? await options.extension(root) : extension;
    if (options.extension !== false && typeof options.extension !== "function") await writeFile(extension, `
let starts: number = 0;
export default function (pi: { on: Function; appendEntry: Function }) {
    pi.on("session_start", async (event: { reason: string }) => {
        await Promise.resolve();
        const marker = \`\${event.reason}:\${starts++}\`;
        pi.appendEntry("start-marker", marker);
    });
}
`);
    const env = await options.env?.(root);
    const child = spawn(binary, ["--agent-dir", agent, ...(options.defaultModel ? [] : ["--model", "fixture/demo"]),
        ...(options.toolArgs ?? ["--no-tools"]),
        ...(options.session === "memory" ? ["--no-session"] :
            options.session === "custom" ? ["--session-dir", join(root, "custom-sessions")] : []),
        ...(options.extension === false || !entryPath ? [] : ["--extension", entryPath]), "--mode", "rpc"], {
        cwd: root,
        ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    const records: Record[] = [];
    let stderr = "";
    let serial = 0;
    let notify = () => {};
    const closed = new Promise<void>((resolve) => child.once("close", () => { notify(); resolve(); }));
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    createInterface({ input: child.stdout }).on("line", (line) => { records.push(JSON.parse(line)); notify(); });
    state.cleanups.unshift(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
    });
    async function waitFor(match: (record: Record) => boolean, start = 0) {
        return new Promise<Record>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out waiting for native RPC: ${stderr}`)), 4000);
            notify = () => {
                const record = records.slice(start).find(match);
                if (record || child.exitCode !== null || child.signalCode !== null) {
                    clearTimeout(timer);
                    if (record) resolve(record);
                    else reject(new Error(`Native RPC exited (${child.exitCode ?? child.signalCode}): ${stderr}`));
                }
            };
            notify();
        });
    }
    async function send(command: Command, success = true) {
        const id = command.id ?? String(++serial);
        child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
        const reply = await waitFor((record) => record.type === "response" && record.id === id);
        if (success) expect(reply.error).toBeUndefined();
        expect(reply.success).toBe(success);
        evidence.operations++;
        evidence.replies.add(`rpc.${command.type}`);
        return reply;
    }
    const streamedStartEntries = () => records.flatMap(({ type, entry }) =>
        type === "entry_appended" && entry?.customType === "start-marker" ? [entry.data] : []);
    const entries = async () => (await send({ type: "get_entries" })).data?.entries ?? [];
    const starts = async () => (await entries()).filter((entry) => entry.customType === "start-marker")
        .map((entry) => entry.data);
    await send({ type: "get_state" });
    return {
        /** Answers a question of the program. */
        answer: (reply: object) => child.stdin.write(JSON.stringify({ type: "extension_ui_response", ...reply }) + "\n"),
        send, starts, streamedStartEntries, entries, records, root, agent, requests, waitFor, stderr: () => stderr,
        async close() {
            child.stdin.end();
            await closed;
            expect(child.exitCode).toBe(0);
            evidence.replies.add("rpc.close");
        },
        async promptOnce(message = "hello") {
            const start = records.length;
            await send({ type: "prompt", message });
            await waitFor(({ type }) => type === "agent_settled", start);
            const user = (await entries()).find(({ message }) => message?.role === "user");
            expect(user).toBeDefined();
            return user?.id ?? "";
        },
        async expectOneStart(command: Command, reason: string) {
            const before = streamedStartEntries().length;
            await send(command);
            const marker = `${reason}:${before}`;
            expect(streamedStartEntries().slice(before)).toEqual([marker]);
            expect((await starts()).filter((entry) => entry === marker)).toEqual([marker]);
        },
    };
}
