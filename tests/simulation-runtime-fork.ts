import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

export function forkCases() {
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
}
