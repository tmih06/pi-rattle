import { readFile, rm, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { startRpc } from "./simulation-rpc-extension.ts";

const increment = 'const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;';
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

export async function runSessionless(code: string) {
    const rpc = await startRpc({ extension: false });
    const result = (await rpc.send({ type: "codemode", code, sessionless: true })).data;
    if (!result?.content) throw new Error("Expected native codemode output");
    expect((await rpc.entries()).filter((entry) => entry.customType === "codemode-store")).toEqual([]);
    return result;
}

export async function readCodemodeStore(branch: unknown[]) {
    const rpc = await startRpc({ extension: false });
    return (await rpc.send({ type: "codemode_read_store", branch })).data;
}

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

    it("truncates output to the token budget and spills the full text", async () => {
        const rpc = await setup();
        const result = await rpc.run(`// @options: {"max_output_tokens": 30}\nfor (let i = 0; i < 100; i++) text("row " + i);\nimage("data:image/png;base64,${pixel}");`);
        const path = result?.fullOutputPath;
        const saved = result?.content?.[0]?.text?.match(/\[Image saved to (.+?\.png) \(image\/png, \d+B\)\]/)?.[1];
        try {
            if (!result || !path || !saved) throw new Error("Expected text spill and saved image");
            expect(result.isError).toBe(false);
            expect(result.output).toMatch(/^Warning: truncated output/);
            expect(result.output).toContain("row 0\n");
            expect(result.output).toContain("tokens truncated");
            expect(result.output).toContain("row 99\n");
            expect(result.output).not.toContain("row 50\n");
            expect(result.output).toContain(`[Full output: ${path} (read with offset/limit)]`);
            expect(result.content?.[0]?.text?.startsWith(result.output + "\n[Image saved to ")).toBe(true);
            expect(result.content?.at(-1)).toEqual({ type: "image", data: pixel, mimeType: "image/png" });
            expect(await readFile(saved)).toEqual(Buffer.from(pixel, "base64"));
            expect(await readFile(path, "utf8")).toBe(
                Array.from({ length: 100 }, (_, i) => `==> text ${i + 1}/100 <==\nrow ${i}`).join("\n"),
            );
        } finally {
            if (path) await rm(path, { force: true });
            if (saved) await rm(saved, { force: true });
        }
        expect((await rpc.run("return { ok: true };"))?.fullOutputPath).toBeUndefined();
    });

    // #10678
    it("formats output at the item limit in linear time", async () => {
        const rpc = await setup();
        const startedAt = performance.now();
        const result = await rpc.run('for (let i = 0; i < 100000; i++) text("");');
        const elapsed = performance.now() - startedAt;
        try {
            expect(result?.isError).toBe(false);
            expect(result?.output).toContain("==> text 100000/100000 <==");
            expect(elapsed).toBeLessThan(5000);
            expect(result?.output).toMatch(/^Warning: truncated output/);
            const path = result?.fullOutputPath;
            if (!path) throw new Error("Expected spill file");
            const full = await readFile(path, "utf8");
            expect(full.startsWith("==> text 1/100000 <==\n")).toBe(true);
            expect(full.endsWith("==> text 100000/100000 <==\n")).toBe(true);
            expect((await stat(path)).mode & 0o777).toBe(0o600);
        } finally {
            if (result?.fullOutputPath) await rm(result.fullOutputPath, { force: true });
        }
        const unicode = await rpc.run('// @options: {"max_output_tokens": 1}\ntext("x😀y😀z");');
        try {
            expect(unicode?.output).toContain("\n\nx…1 tokens truncated…z\n");
            if (!unicode?.fullOutputPath) throw new Error("Expected spill file");
            expect(await readFile(unicode.fullOutputPath, "utf8")).toBe("x😀y😀z");
        } finally {
            if (unicode?.fullOutputPath) await rm(unicode.fullOutputPath, { force: true });
        }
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
