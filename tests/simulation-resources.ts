import { NativeSimulation } from "./simulation-client.mjs";

async function request(method: string, params: { cwd: string }) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native resource discovery used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, params.cwd);
    state.sessions.push(native);
    try {
        await native.hello();
        return await native.request(method, params);
    } finally {
        await native.close();
    }
}

export class DefaultPackageManager {
    constructor(private readonly options: { cwd: string; agentDir: string; settingsManager: { getGlobalSettings(): unknown } }) {}

    async resolve() {
        const { cwd, agentDir, settingsManager } = this.options;
        const params = { cwd, agentDir, settings: settingsManager.getGlobalSettings() };
        return request("resources.resolvePackages", params);
    }
}

export class DefaultResourceLoader {
    private snapshot: {
        settings: { globalSettings: { prompts?: string[] } };
        skills: { skills: Array<{ name: string; description: string; filePath: string }>; diagnostics: Diagnostics };
        prompts: { prompts: Array<{ name: string; description: string; filePath: string; content: string }>; diagnostics: Diagnostics };
        agentsFiles: Array<{ path: string; content: string }>;
    } | undefined;

    constructor(private readonly options: { cwd: string; agentDir: string; noSkills?: boolean; noPromptTemplates?: boolean; noContextFiles?: boolean;
        promptPaths?: string[]; skillPaths?: string[];
        settingsManager?: { reloadResources(options: object): Promise<NonNullable<DefaultResourceLoader["snapshot"]>> } }) {}

    private native: NativeSimulation | undefined;

    async startSession() {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native resource session used outside a test");
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, this.options.cwd);
        this.native = native;
        state.sessions.push(native);
        state.cleanups.push(() => native.close());
        await native.hello();
        await native.request("init", {});
        await this.reload();
    }

    async reload() {
        const { settingsManager, ...options } = this.options;
        this.snapshot = this.native ? await this.native.request("resources.reload", options) : settingsManager
            ? await settingsManager.reloadResources(options)
            : await request("resources.reload", options);
    }

    async reloadSession() {
        if (!this.native) throw new Error("Call startSession() before reloadSession()");
        const { settingsManager: _, ...options } = this.options;
        this.snapshot = await this.native.request("session.reload", options);
    }

    getSkills() {
        if (!this.snapshot) throw new Error("Call reload() before getSkills()");
        return this.snapshot.skills;
    }
    getPrompts() {
        if (!this.snapshot) throw new Error("Call reload() before getPrompts()");
        return this.snapshot.prompts;
    }

    getGlobalSettings() {
        if (!this.snapshot) throw new Error("Call reload() before getGlobalSettings()");
        return this.snapshot.settings.globalSettings;
    }

    getAgentsFiles() {
        if (!this.snapshot) throw new Error("Call reload() before getAgentsFiles()");
        return { agentsFiles: this.snapshot.agentsFiles };
    }
}

type Diagnostics = Array<{ type: string; collision?: { name: string; loserPath: string } }>;
