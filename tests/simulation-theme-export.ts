import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startRpc } from "../simulation-rpc-extension.ts";

describe("regression #5596: missing configured theme export", () => {
    it("exports with the active fallback theme when the configured theme is missing", async () => {
        const { agent, root, send, promptOnce } = await startRpc({
            extension: false, settings: { theme: "missing-theme" }, response: "hello",
        });
        await promptOnce("hi");
        const outputPath = join(root, "export.html");
        await expect(send({ type: "export_html", outputPath }).then((reply) => reply.data?.path)).resolves.toBe(outputPath);
        expect(existsSync(outputPath)).toBe(true);
        expect(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).theme).toBe("missing-theme");
        const html = readFileSync(outputPath, "utf8");
        expect(html).toContain("background:#18181e");
        expect(html).toContain("<pre>hello</pre>");
    });
});
