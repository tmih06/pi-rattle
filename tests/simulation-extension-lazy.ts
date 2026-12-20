import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startRpc } from "../simulation-rpc-extension.ts";

describe("extension loader lazy imports", () => {
    // #9540: the native loader uses esbuild instead of jiti.
    it("defers ordinary jiti and its virtual modules until importing an extension", async () => {
        const unloaded = await startRpc({
            extension: false,
            async esbuild(root) {
                const path = join(root, "unexpected-esbuild");
                await writeFile(path, '#!/bin/sh\nprintf invoked > "$0.called"\nexit 1\n');
                await chmod(path, 0o700);
                return path;
            },
        });
        expect((await unloaded.entries()).some(({ customType }) => customType === "lazy-module")).toBe(false);
        await expect(readFile(join(unloaded.root, "unexpected-esbuild.called"))).rejects.toMatchObject({ code: "ENOENT" });

        const loaded = await startRpc({
            async esbuild(root) {
                const path = join(root, "esbuild-wrapper");
                await writeFile(path, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.called"\nexec "$PI_TEST_REAL_ESBUILD" "$@"\n');
                await chmod(path, 0o700);
                return path;
            },
            async extension(root) {
                const path = join(root, "lazy.ts");
                await writeFile(path, `
                    import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
                    export default pi => pi.on("session_start", () => {
                        const level: string = clampThinkingLevel({ reasoning: false }, "high");
                        pi.appendEntry("lazy-module", level);
                    });
                `);
                return path;
            },
        });
        const invocations = (await readFile(join(loaded.root, "esbuild-wrapper.called"), "utf8")).trim().split("\n");
        expect(invocations.filter((argument) => argument === join(loaded.root, "lazy.ts"))).toHaveLength(1);
        expect((await loaded.entries()).filter(({ customType }) => customType === "lazy-module")
            .map(({ data }) => data)).toEqual(["off"]);
    });
});
