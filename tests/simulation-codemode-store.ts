import { describe, expect, it } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

const increment = 'const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;';

async function setup() {
    const rpc = await startRpc({ extension: false });
    return {
        ...rpc,
        async run(code: string) {
            return (await rpc.send({ type: "codemode", code })).data;
        },
        async storeEntries() {
            return (await rpc.entries()).filter((entry) => entry.customType === "codemode-store").map((entry) => entry.data);
        },
    };
}

describe("codemode options and store", () => {
    it("persists store() writes as custom entries for later calls", async () => {
        const rpc = await setup();
        expect((await rpc.run(increment))?.value).toBe(1);
        expect((await rpc.run(increment))?.value).toBe(2);
        expect(await rpc.storeEntries()).toEqual([
            { set: { count: 1 }, delete: [] },
            { set: { count: 2 }, delete: [] },
        ]);
        const appended = rpc.records.filter((entry) =>
            entry.type === "entry_appended" && entry.entry?.customType === "codemode-store");
        expect(appended).toHaveLength(2);
        expect((await rpc.run('store("count", undefined);\nreturn load("count") === undefined;'))?.value).toBe(true);
        expect((await rpc.storeEntries()).at(-1)).toEqual({ set: {}, delete: ["count"] });
    });

    it("appends nothing for failed scripts or scripts without writes", async () => {
        const rpc = await setup();
        expect((await rpc.run('store("count", 5);\nthrow new Error("boom");'))?.isError).toBe(true);
        expect((await rpc.run('return load("count") ?? "missing";'))?.isError).toBe(false);
        expect(await rpc.storeEntries()).toEqual([]);
    });

    it("loads the values written on the current branch", async () => {
        const rpc = await setup();
        const firstPrompt = await rpc.promptOnce("go");
        expect((await rpc.run(increment))?.value).toBe(1);
        expect((await rpc.run(increment))?.value).toBe(2);
        await rpc.send({ type: "fork", entryId: firstPrompt, position: "at" });
        expect((await rpc.run(increment))?.value).toBe(1);
    });
});
