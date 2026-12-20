import { NativeSimulation } from "./simulation-client.mjs";

export async function modelSelectorRuntime(cwd: string, modelsPath: string) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native model picker used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
    state.sessions.push(native);
    state.cleanups.push(() => native.close());
    await native.hello();
    await native.request("init", { modelsPath });
    return {
        getModel: async (provider: string, id: string) => (await native.request("models.get", { provider, id })) ?? undefined,
        openSelector: (width: number): Promise<string[]> => native.request("models.openSelector", { width }),
    };
}
