import type { createFindToolDefinition as FindToolFactory } from "../../src/core/tools/find.ts";
import { resolve, type PlatformPath } from "node:path";
import { NativeSimulation } from "./simulation-client.mjs";

async function execute(cwd: string, method: string, params: unknown) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native simulation tool used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
    state.sessions.push(native);
    try {
        await native.hello();
        await native.request("init", {});
        return await native.request(method, params);
    } finally {
        await native.close();
    }
}

export function relativizeFindResultPath(path: string, root: string, platform: PlatformPath) {
    if (platform.sep !== "/") throw new Error("Unsupported native simulation: Windows find paths");
    return execute(process.cwd(), "find.relativize", { path, root });
}

export const createFindToolDefinition = ((cwd, options) => {
    return {
        async execute(_id, args, signal, _onUpdate, ctx) {
            if (signal) throw new Error("Unsupported native simulation: abortable find tools");
            const base = ctx?.cwd ?? cwd;
            if (options?.operations) {
                const root = resolve(base, args.path || ".");
                const limit = Math.max(1, Math.floor(args.limit ?? 1000));
                if (!(await options.operations.exists(root))) throw new Error(`Path not found: ${root}`);
                const matches = await options.operations.glob(args.pattern, root, {
                    ignore: ["**/node_modules/**", "**/.git/**"], limit: limit + 1,
                });
                return execute(base, "find.customResult", { root, matches, limit });
            }
            return execute(base, "tool.run", { name: "find", arguments: args });
        },
    };
}) satisfies (...args: Parameters<typeof FindToolFactory>) => Pick<ReturnType<typeof FindToolFactory>, "execute">;
