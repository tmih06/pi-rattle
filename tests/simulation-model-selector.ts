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
        models: await native.request("models.list", {}) as Model[],
        getModel: async (provider: string, id: string) => (await native.request("models.get", { provider, id })) ?? undefined,
        async openSelector(current?: Model, scope?: Model[]) {
            await native.request("models.openSelector", { current, scope });
            return {
                render: (width: number): Promise<string[]> => native.request("models.renderSelector", width),
                handleInput: (key: string) => native.request("models.selectorInput", key),
            };
        },
        async openScopedOrder(config: { allModels: Model[]; enabledModelIds: string[] | null },
            callbacks: { onChange: (ids: string[]) => void; onPersist: () => void; onCancel: () => void }) {
            await native.request("models.openScopedOrder", {
                all: config.allModels.map(({ provider, id }) => `${provider}/${id}`), enabled: config.enabledModelIds,
            });
            return {
                async handleInput(key: string) {
                    const ids = await native.request("models.scopedOrderInput", key);
                    if (ids !== null) callbacks.onChange(ids);
                },
            };
        },
    };
}
