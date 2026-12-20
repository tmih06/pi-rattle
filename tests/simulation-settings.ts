import { NativeSimulation } from "./simulation-client.mjs";

export class InMemorySettingsStorage {
    private readonly entries = { global: "{}", project: "{}" };

    withLock(scope: keyof typeof this.entries, update: (current: string) => string) {
        this.entries[scope] = update(this.entries[scope]);
    }

    snapshot() {
        return { ...this.entries };
    }
}

export const SettingsManager = {
    async inMemory(initial: object) {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native settings used outside a test");
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
        state.sessions.push(native);
        state.cleanups.push(() => native.close());
        await native.hello();
        await native.request("settings.memory.init", initial);
        let snapshot: any;
        let pending = Promise.resolve();
        return {
            setTheme(theme: string) {
                pending = pending.then(() => native.request("settings.memory.theme", theme));
            },
            async flush() {
                await pending;
                await native.request("settings.memory.flush");
            },
            async reload() {
                await pending;
                snapshot = await native.request("settings.memory.reload");
            },
            getDefaultThinkingLevel: () => snapshot.defaultThinkingLevel,
            getImageAutoResize: () => snapshot.imageAutoResize,
            getCompactionEnabled: () => snapshot.compactionEnabled,
            getGlobalSettings: () => snapshot.globalSettings,
            getTheme: () => snapshot.theme,
        };
    },
    fromStorage(storage: InMemorySettingsStorage) {
        return {
            async getProviderRetrySettings() {
                const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
                if (!state) throw new Error("Native settings used outside a test");
                const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
                state.sessions.push(native);
                try {
                    await native.hello();
                    return await native.request("settings.providerRetry", storage.snapshot());
                } finally {
                    await native.close();
                }
            },
        };
    },
};
