import type { createFindToolDefinition as FindToolFactory } from "../../src/core/tools/find.ts";
import type { PlatformPath } from "node:path";
import { NativeSimulation } from "./simulation-client.mjs";

async function execute(cwd: string, method: string, params: unknown, callbacks?: (native: NativeSimulation) => void) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native simulation tool used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
    state.sessions.push(native);
    try {
        await native.hello();
        await native.request("init", {});
        callbacks?.(native);
        return await native.request(method, params);
    } finally {
        await native.close();
    }
}

export function relativizeFindResultPath(path: string, root: string, platform: PlatformPath) {
    return execute(process.cwd(), "find.relativize", { path, root, windows: platform.sep === "\\" });
}

export const createFindToolDefinition = ((cwd, options) => {
    return {
        async execute(_id, args, signal, _onUpdate, ctx) {
            if (signal) throw new Error("Unsupported native simulation: abortable find tools");
            const base = ctx?.cwd ?? cwd;
            if (options?.operations) {
                const { operations } = options;
                return execute(base, "find.customResult", { arguments: args, exists: 1, glob: 2 }, (native) => {
                    native.callbacks.set(1, (...parameters: Parameters<typeof operations.exists>) => operations.exists(...parameters));
                    native.callbacks.set(2, (...parameters: Parameters<NonNullable<typeof operations.glob>>) => operations.glob!(...parameters));
                });
            }
            return execute(base, "tool.run", { name: "find", arguments: args });
        },
    };
}) satisfies (...args: Parameters<typeof FindToolFactory>) => Pick<ReturnType<typeof FindToolFactory>, "execute">;
