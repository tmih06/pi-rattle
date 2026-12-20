import { NativeSimulation } from "./simulation-client.mjs";
import type { BashOperations } from "../../src/core/tools/bash.ts";
export type { BashOperations };

export function createBashTool(cwd: string, options?: { operations?: BashOperations }) {
    return {
        async execute(_id: string, args: { command: string; timeout?: number }) {
            const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
            if (!state) throw new Error("Native bash used outside a test");
            const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
            state.sessions.push(native);
            try {
                await native.hello();
                await native.request("init", {});
                const operations = options?.operations;
                if (operations) {
                    native.onBashFixture = (command: string, dir: string, timeout: number | null, onData: (data: Buffer) => void) =>
                        operations.exec(command, dir, { timeout: timeout ?? undefined, onData });
                    return await native.request("bash.custom", { arguments: args, callback: 1 });
                }
                return await native.request("tool.run", { name: "bash", arguments: args });
            } finally {
                await native.close();
            }
        },
    };
}
