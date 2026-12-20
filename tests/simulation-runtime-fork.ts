import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

async function writeTarget(root: string, model = "demo", sessionDir?: string) {
    const cwd = join(root, "other");
    await mkdir(cwd);
    if (sessionDir) await mkdir(sessionDir, { recursive: true });
    const path = join(sessionDir ?? cwd, "target.jsonl");
    const timestamp = new Date().toISOString();
    await writeFile(path, [
        { type: "session", version: 3, id: "target", timestamp, cwd },
        { type: "model_change", id: "model", parentId: null, timestamp, provider: "fixture", modelId: model },
        { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp, thinkingLevel: "off" },
        { type: "message", id: "user", parentId: "thinking", timestamp,
            message: { role: "user", content: "other", timestamp: Date.now() } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return { cwd, path };
}

export function forkCases() {
    it("leaves no copy behind when an import fails on a missing session cwd", async () => {
        const rpc = await startRpc({ extension: false, session: "custom" });
        const directory = join(rpc.root, "custom-sessions");
        const { cwd, path } = await writeTarget(rpc.root);
        const source = join(rpc.root, "orphan.jsonl");
        await writeFile(source, await readFile(path));
        await rm(cwd, { recursive: true });
        const failed = await rpc.send({ type: "import_session", sessionPath: source }, false);
        expect(failed.error).toContain("Stored session working directory does not exist:");
        expect(existsSync(join(directory, "orphan.jsonl"))).toBe(false);
        await rpc.send({ type: "import_session", sessionPath: source, cwdOverride: rpc.root });
        expect((await rpc.send({ type: "get_state" })).data?.sessionFile).toBe(join(directory, "orphan.jsonl"));
        expect(existsSync(join(directory, "orphan-1.jsonl"))).toBe(false);
    });

    it("preserves an existing session when importing a file with the same name", async () => {
        const rpc = await startRpc({ extension: false, session: "custom" });
        const directory = join(rpc.root, "custom-sessions");
        const { path } = await writeTarget(rpc.root);
        const source = await readFile(path, "utf8");
        const stored = join(directory, "target.jsonl");
        const existing = source.replace('"id":"target"', '"id":"stored"');
        await mkdir(directory, { recursive: true });
        await writeFile(stored, existing);
        await rpc.send({ type: "import_session", sessionPath: path });
        const imported = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        expect(imported).toBe(join(directory, "target-1.jsonl"));
        expect(await readFile(stored, "utf8")).toBe(existing);
        expect(await readFile(imported!, "utf8")).toBe(source);
    });

    it("clones a session continued in another cwd into that cwd", async () => {
        const rpc = await startRpc({ extension: false, session: "custom" });
        const directory = join(rpc.root, "custom-sessions");
        const { cwd, path } = await writeTarget(rpc.root, "demo", directory);
        await rm(cwd, { recursive: true });
        await rpc.send({ type: "switch_session", sessionPath: path, cwdOverride: rpc.root });
        await rpc.send({ type: "fork", position: "at", entryId: (await rpc.entries()).at(-1)?.id });
        const fork = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        expect(dirname(fork!)).toBe(directory);
        const bash = await rpc.send({ type: "bash", command: "pwd -P" });
        expect(bash.data?.output?.trim()).toBe(await realpath(rpc.root));
        expect(JSON.parse((await readFile(fork!, "utf8")).split("\n")[0]).cwd).toBe(await realpath(rpc.root));
        expect(JSON.parse((await readFile(path, "utf8")).split("\n")[0]).cwd).toBe(cwd);
    });

    it("keeps a custom session directory across resume, new session and fork", async () => {
        const rpc = await startRpc({ extension: false, session: "custom" });
        const directory = join(rpc.root, "custom-sessions");
        await rpc.promptOnce("hello");
        const first = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        expect(dirname(first!)).toBe(directory);
        await rpc.send({ type: "new_session" });
        await rpc.send({ type: "switch_session", sessionPath: first });
        expect(dirname((await rpc.send({ type: "get_state" })).data?.sessionFile!)).toBe(directory);
        await rpc.send({ type: "new_session" });
        expect(dirname((await rpc.send({ type: "get_state" })).data?.sessionFile!)).toBe(directory);
        await rpc.send({ type: "switch_session", sessionPath: first });
        await rpc.send({ type: "fork", entryId: (await rpc.entries()).at(-1)?.id, position: "at" });
        expect(dirname((await rpc.send({ type: "get_state" })).data?.sessionFile!)).toBe(directory);
    });

    it("reports why an unflushed session cannot be forked", async () => {
        const rpc = await startRpc({ extension: false });
        const path = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        expect(path).toBeTruthy();
        expect(existsSync(path!)).toBe(false);
        const leaf = (await rpc.entries()).at(-1);
        expect(leaf?.id).toBeTruthy();
        const result = await rpc.send({ type: "fork", entryId: leaf?.id, position: "at" }, false);
        expect(result.error).toBe("This session has not been saved yet. Send a message before cloning or forking it.");
    });

    it("duplicates the current active branch when forking at the current position", async () => {
        const rpc = await startRpc({ extension: false });
        await rpc.promptOnce("hello");
        await rpc.promptOnce("again");
        const path = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        const messages = (await rpc.send({ type: "get_messages" })).data?.messages;
        const leaf = (await rpc.entries()).at(-1);
        expect(leaf?.id).toBeTruthy();
        const result = await rpc.send({ type: "fork", entryId: leaf?.id, position: "at" });
        expect(result.data).toEqual({ cancelled: false });
        expect((await rpc.send({ type: "get_state" })).data?.sessionFile).not.toEqual(path);
        expect((await rpc.send({ type: "get_messages" })).data?.messages).toEqual(messages);
    });

    it("duplicates the current active branch in-memory when forking at the current position", async () => {
        const rpc = await startRpc({ extension: false, session: "memory" });
        await rpc.promptOnce("hello");
        await rpc.promptOnce("again");
        expect((await rpc.send({ type: "get_state" })).data?.sessionFile).toBeUndefined();
        const messages = (await rpc.send({ type: "get_messages" })).data?.messages;
        const leaf = (await rpc.entries()).at(-1);
        expect(leaf?.id).toBeTruthy();
        expect((await rpc.send({ type: "fork", entryId: leaf?.id, position: "at" })).data).toEqual({ cancelled: false });
        expect((await rpc.send({ type: "get_state" })).data?.sessionFile).toBeUndefined();
        expect((await rpc.send({ type: "get_messages" })).data?.messages).toEqual(messages);
    });

    it("throws when forking with an invalid entry id", async () => {
        const rpc = await startRpc({ extension: false });
        const result = await rpc.send({ type: "fork", entryId: "missing-entry" }, false);
        expect(result.error).toBe("Invalid entry ID for forking");
    });

    it("updates the runtime session cwd on cross-cwd session replacement", async () => {
        const rpc = await startRpc({ extension: false });
        const { cwd, path } = await writeTarget(rpc.root);
        await rpc.send({ type: "switch_session", sessionPath: path });
        const bash = await rpc.send({ type: "bash", command: "pwd -P" });
        expect(bash.data?.output?.trim()).toBe(await realpath(cwd));
        await rpc.send({ type: "fork", position: "at", entryId: (await rpc.entries()).at(-1)?.id });
        const fork = (await rpc.send({ type: "get_state" })).data?.sessionFile;
        expect(dirname(fork!)).not.toBe(dirname(path));
        expect(JSON.parse((await readFile(fork!, "utf8")).split("\n")[0]).cwd).toBe(await realpath(cwd));
    });

    it("restores model and thinking state from the destination session", async () => {
        const rpc = await startRpc({ extension: false, defaultModel: true });
        const { path } = await writeTarget(rpc.root, "other");
        await rpc.send({ type: "switch_session", sessionPath: path });
        const state = (await rpc.send({ type: "get_state" })).data;
        expect(state?.model?.id).toBe("other");
        expect(state?.thinkingLevel).toBe("off");
    });
}
