import { NativeSimulation } from "./simulation-client.mjs";

type Model = { provider: string; id: string };

export async function modelSelectorRuntime(cwd: string, options: { modelsPath?: string; models?: object[] }) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native model picker used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, cwd);
    state.sessions.push(native);
    state.cleanups.push(() => native.close());
    await native.hello();
    await native.request("init", options);
    return {
        getModel: async (provider: string, id: string) => (await native.request("models.get", { provider, id })) ?? undefined,
        async openSelector(current?: Model, scope?: Model[]) {
            await native.request("models.openSelector", { current, scope });
            return {
                render: (width: number): Promise<string[]> => native.request("models.renderSelector", width),
                handleInput: (key: string) => native.request("models.selectorInput", key),
            };
        },
    };
}
