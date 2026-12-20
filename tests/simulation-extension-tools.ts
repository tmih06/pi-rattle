import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startRpc } from "./simulation-rpc-extension.ts";

export async function toolSession(toolArgs: string[], extension: boolean | ((pi: never) => void) = true) {
    const rpc = await startRpc({
        toolArgs,
        extension: extension && (async (root) => {
            const path = join(root, "tools.ts");
            await writeFile(path, typeof extension === "function" ? `export default (${extension.toString()});` : `
                export default function (pi: { on: Function; registerTool: Function }) {
                    pi.on("session_start", () => pi.registerTool({
                        name: "dynamic_tool",
                        label: "Dynamic Tool",
                        description: "Tool registered from session_start",
                        promptSnippet: "Run dynamic test behavior",
                        parameters: { type: "object", properties: {} },
                        execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
                    }));
                }
            `);
            return path;
        }),
    });
    const { data } = await rpc.send({ type: "get_tools" });
    if (!data) throw new Error("Expected native tool snapshot");
    return {
        getAllTools: () => data.all?.map((name) => ({ name })),
        getActiveToolNames: () => data.active,
        systemPrompt: data.systemPrompt,
    };
}
