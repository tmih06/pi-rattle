import type { ExtensionAPI } from "../../src/index.ts";
import { NativeSimulation } from "./simulation-client.mjs";

type Factory = (api: ExtensionAPI) => void | Promise<void>;

export class DefaultResourceLoader {
    private snapshot: unknown;

    constructor(private readonly options: {
        cwd: string;
        agentDir: string;
        noSkills: boolean;
        noPromptTemplates: boolean;
        noThemes: boolean;
        extensionFactories: Array<Factory | { name: string; hidden?: boolean; factory: Factory }>;
    }) {}

    async reload() {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native inline extensions used outside a test");
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, this.options.cwd);
        state.sessions.push(native);
        try {
            await native.hello();
            const factories = this.options.extensionFactories.map((input, index) => {
                const callback = index + 1;
                const factory = typeof input === "function" ? input : input.factory;
                native.callbacks.set(callback, async () => {
                    const api = new Proxy({} as ExtensionAPI, {
                        get(_target, key) {
                            throw new Error(`Unsupported inline extension fixture API: ${String(key)}`);
                        },
                    });
                    await factory(api);
                    return null;
                });
                return typeof input === "function" ? { callback } : { callback, name: input.name, hidden: input.hidden };
            });
            this.snapshot = await native.request("extensions.loadInline", factories);
        } finally {
            await native.close();
        }
    }

    getExtensions() {
        return this.snapshot;
    }
}
