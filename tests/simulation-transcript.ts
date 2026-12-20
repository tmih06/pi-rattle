import { NativeSimulation } from "./simulation-client.mjs";

export async function createTranscript() {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native transcript used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    state.sessions.push(native);
    state.cleanups.push(() => native.close());
    await native.hello();
    type Snapshot = { lines: string[]; pending: string[] };
    return {
        load: (entries: object[]): Promise<Snapshot> => native.request("transcript.load", entries),
        event: (event: object): Promise<Snapshot> => native.request("transcript.event", event),
        toggleThinking: (): Promise<boolean> => native.request("transcript.toggleThinking", {}),
        snapshot: (): Promise<Snapshot> => native.request("transcript.snapshot", {}),
    };
}
