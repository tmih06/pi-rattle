import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startRpc } from "../simulation-rpc-extension.ts";

async function loadTestModule(source: string) {
    const rpc = await startRpc({
        async extension(root) {
            const path = join(root, "models.ts");
            await writeFile(path, source);
            return path;
        },
    });
    return (await rpc.entries()).find(({ customType }) => customType === "models-probe")?.data;
}

describe("pi-ai/models virtual module", () => {
    it("exposes the pi-ai /models entrypoint to extensions", async () => {
        expect(await loadTestModule(`
            import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
            export default pi => pi.on("session_start", () => pi.appendEntry("models-probe", [
                typeof clampThinkingLevel,
                clampThinkingLevel({ reasoning: false }, "high"),
                clampThinkingLevel({ reasoning: true, thinkingLevelMap: { high: null, xhigh: "x" } }, "high"),
            ]));
        `)).toEqual(["function", "off", "xhigh"]);
    });

    it("exposes the same module under the legacy @mariozechner scope", async () => {
        expect(await loadTestModule(`
            import * as current from "@earendil-works/pi-ai/models";
            import * as legacy from "@mariozechner/pi-ai/models";
            export default pi => pi.on("session_start", () => pi.appendEntry("models-probe", current === legacy));
        `)).toBe(true);
    });
});
