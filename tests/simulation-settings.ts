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
