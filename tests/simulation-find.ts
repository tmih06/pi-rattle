import type { createFindToolDefinition as FindToolFactory } from "../../src/core/tools/find.ts";
import { NativeSimulation } from "./simulation-client.mjs";

export const createFindToolDefinition = ((cwd, options) => {
    if (options) throw new Error("Unsupported native simulation: custom find operations");
    return {
        async execute(_id, args, signal, _onUpdate, ctx) {
            if (signal) throw new Error("Unsupported native simulation: abortable find tools");
            const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
            if (!state) throw new Error("Native simulation tool used outside a test");
            const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, ctx?.cwd ?? cwd);
            state.sessions.push(native);
            try {
                await native.hello();
                await native.request("init", {});
                return await native.request("tool.run", { name: "find", arguments: args });
            } finally {
                await native.close();
            }
        },
    };
}) satisfies (...args: Parameters<typeof FindToolFactory>) => Pick<ReturnType<typeof FindToolFactory>, "execute">;
