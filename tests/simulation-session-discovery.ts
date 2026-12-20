import { getSessionsDir } from "../../src/config.ts";
import { NativeSimulation } from "./simulation-client.mjs";

export async function sessionEntryToContextMessages(entry: unknown) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native session projection used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    state.sessions.push(native);
    try {
        await native.hello();
        return await native.request("session.entryMessages", entry);
    } finally {
        await native.close();
    }
}

export const SessionManager = {
    async listAll() {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native session discovery used outside a test");
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
        state.sessions.push(native);
        try {
            await native.hello();
            await native.request("init", {});
            const sessions = await native.request("session.discover", { directory: getSessionsDir() });
            return sessions.map((session: { created: string; modified: string }) => ({
                ...session, created: new Date(session.created), modified: new Date(session.modified),
            }));
        } finally {
            await native.close();
        }
    },
};
