import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

export function forkCases() {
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
}
