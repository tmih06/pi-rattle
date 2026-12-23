import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startRpc } from "../simulation-rpc-extension.ts";

describe("regression #8092: extension entries are realpath'd before jiti load", () => {
    it("loads an extension whose declared dep is only reachable via the pnpm store", async () => {
        const rpc = await startRpc({
            async extension(root) {
                const store = join(root, "node_modules", ".pnpm", "@test+ext@1.0.0", "node_modules", "@test");
                const ext = join(store, "ext");
                const dep = join(store, "dep");
                const top = join(root, "node_modules", "@test");
                await Promise.all([ext, dep, top].map((path) => mkdir(path, { recursive: true })));
                await writeFile(join(dep, "index.js"), "export const value = 42;\n");
                await writeFile(join(ext, "index.ts"), `
                    import { value } from "@test/dep";
                    export default function (pi: { on: Function; appendEntry: Function }) {
                        pi.on("session_start", () => pi.appendEntry("resolved-dependency", value));
                    }
                `);
                await symlink(ext, join(top, "ext"), "dir");
                return join(top, "ext", "index.ts");
            },
        });
        expect((await rpc.entries()).filter(({ customType }) => customType === "resolved-dependency")
            .map(({ data }) => data)).toEqual([42]);
    });
});
