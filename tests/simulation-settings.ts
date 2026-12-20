import { NativeSimulation } from "./simulation-client.mjs";

async function request(method: string, params: unknown) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native settings used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    state.sessions.push(native);
    try {
        await native.hello();
        return await native.request(method, params);
    } finally {
        await native.close();
    }
}

export const splitBom = (content: string) => request("text.splitBom", content);
export const parseFrontmatter = (content: string) => request("resources.parseFrontmatter", content);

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
    async create(cwd: string, agentDir: string) {
        const snapshot = await request("settings.disk.load", { cwd, agentDir });
        let updates: Record<string, unknown> = {};
        return {
            getDefaultModel: () => snapshot.defaultModel,
            getDefaultProvider: () => snapshot.defaultProvider,
            setTheme(theme: string) { updates.theme = theme; },
            async flush() {
                await request("settings.disk.update", { cwd, agentDir, updates });
                updates = {};
            },
        };
    },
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
            async reloadResources(options: object) {
                await pending;
                const resources = await native.request("resources.reload", options);
                snapshot = resources.settings;
                return resources.skills;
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
