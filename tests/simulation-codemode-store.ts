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
    it("applies the timeout_ms option and rejects invalid options", async () => {
        const rpc = await setup();
        expect(await rpc.run('// @options: {"timeout_ms": 200}\nwhile (true) {}')).toEqual({
            isError: true, error: "Script timed out",
        });
        expect(await rpc.run('// @options: {"yield": 1}\ntext(1)')).toEqual({
            isError: true, error: "@options only supports `max_output_tokens` and `timeout_ms`; got `yield`",
        });
        expect(await rpc.run('// count\n// @options: {"timeout_ms": 200}\nwhile (true) {}')).toEqual({
            isError: true, error: "The // @options: line must be the first line of the input; found one on line 2",
        });
        expect(await rpc.run('// @options: {"timeout_ms": 1.5}\nreturn 1;')).toEqual({
            isError: true, error: "@options field `timeout_ms` must be a positive integer up to 2147483647",
        });
    });

    it("limits script memory so runaway allocations fail inside the script", async () => {
        const rpc = await setup();
        const result = await rpc.run(
            '// @options: {"timeout_ms": 30000}\nlet a = [];\ntry { while (true) a.push("x".repeat(1 << 20) + a.length); } catch (error) { const n = a.length; a = null; return { n, error: String(error) }; }',
        );
        expect(result?.isError).toBe(false);
        const { n, error } = result?.value as { n: number; error: string };
        expect(error).toContain("out of memory");
        expect(n).toBeLessThan(512);
    });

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
        const result = await rpc.run('text("one\\ntwo");\nconsole.log("a");\nconsole.log("b", { x: 2 });\ntext("three\\n");\nreturn 4;');
        expect(result).toEqual({
            isError: false,
            value: 4,
            output: "==> text 1/3 <==\none\ntwo\n==> text 2/3 <==\nthree\n==> text 3/3 <==\n4\n<console_output>\na\nb {\"x\":2}\n</console_output>",
        });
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
