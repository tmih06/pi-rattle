import { NativeSimulation } from "./simulation-client.mjs";

export async function parseArgs(argv: string[]) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native CLI parser used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    state.sessions.push(native);
    try {
        await native.hello();
        const { flags, unknownFlags, messages, fileArgs, diagnostics } = await native.request("cli.parse", argv);
        const parsed = new Map<string, string | null>(flags);
        return {
            provider: parsed.get("--provider") ?? undefined,
            continue: parsed.has("--continue") || undefined,
            messages, fileArgs, diagnostics,
            unknownFlags: new Map(unknownFlags),
        };
    } finally {
        await native.close();
    }
}
