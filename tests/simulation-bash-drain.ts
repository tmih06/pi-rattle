import { describe, expect, it } from "vitest";
import { createBashTool } from "../simulation-bash.ts";

function bash(command: string, timeout: number) {
    return createBashTool(process.cwd()).execute("bash-drain", { command, timeout });
}

describe("issue #5303 bash output truncation past exit", () => {
    it("captures output emitted after exit while a descendant holds stdout open", async () => {
        const ticker = `"${process.execPath}" -e "let i = 0; const timer = setInterval(() => { console.log('TICK' + ++i); if (i === 15) clearInterval(timer); }, 20)"`;
        const result = await bash(`${ticker} & sleep 0.15; printf 'HEAD\\n'; exit`, 2);
        const output: string = result.content[0].text;
        expect(result.structuredContent.exit_code).toBe(0);
        expect(output).toContain("HEAD");
        expect(output).toContain("TICK15");
        expect(output.indexOf("HEAD")).toBeLessThan(output.indexOf("TICK15"));
    });

    it("resolves after the grace when a descendant holds stdout open but stays quiet", async () => {
        const result = await bash("(sleep 1; echo late) & echo DONE; exit", 0.5);
        expect(result.structuredContent.exit_code).toBe(0);
        expect(result.content[0].text).toBe("DONE\n");
    });
});
