import { NativeSimulation } from "./simulation-client.mjs";

export function createBashTool(cwd: string) {
    return {
        async execute(_id: string, args: { command: string; timeout?: number }) {
            const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
            if (!state) throw new Error("Native bash used outside a test");
            const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
            state.sessions.push(native);
            try {
                await native.hello();
                await native.request("init", {});
                return await native.request("tool.run", { name: "bash", arguments: args });
            } finally {
                await native.close();
            }
        },
    };
}
