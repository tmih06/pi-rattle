import { NativeSimulation } from "./simulation-client.mjs";

export class DefaultResourceLoader {
    private snapshot: { skills: Array<{ name: string; description: string; filePath: string }>;
        diagnostics: Array<{ type: string; collision?: { name: string; loserPath: string } }> } | undefined;

    constructor(private readonly options: { cwd: string; agentDir: string }) {}

    async reload() {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native resource discovery used outside a test");
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, this.options.cwd);
        state.sessions.push(native);
        try {
            await native.hello();
            this.snapshot = await native.request("resources.discoverSkills", this.options);
        } finally {
            await native.close();
        }
    }

    getSkills() {
        if (!this.snapshot) throw new Error("Call reload() before getSkills()");
        return this.snapshot;
    }
}
