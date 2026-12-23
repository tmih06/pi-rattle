import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSimulation } from "./simulation-client.mjs";

export const SessionManager = {
    async inMemory() {
        const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
        if (!state) throw new Error("Native session fork used outside a test");
        const path = await mkdtemp(join(tmpdir(), "pi-rattle-fork-"));
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, path);
        state.sessions.push(native);
        state.cleanups.push(async () => {
            try { await native.close(); }
            finally { await rm(path, { recursive: true, force: true }); }
        });
        await native.hello();
        await native.request("init", {});
        let snapshot = await native.request("session.open", { path: join(path, "source.jsonl") });
        let sequence = 0;
        async function append(method: string, fields: object) {
            const entryId = `fixture-${++sequence}`;
            snapshot = await native.request(method, { ...fields, entryId });
            return snapshot.leafId;
        }
        return {
            appendMessage: (message: unknown) => append("session.appendMessage", { message }),
            appendLabelChange: (targetId: string, label?: string) => append("session.appendLabel", { targetId, label }),
            appendCompaction: (summary: string, firstKeptEntryId: string, tokensBefore: number) =>
                append("session.appendCompaction", { summary, firstKeptEntryId, tokensBefore }),
            async createBranchedSession(entryId: string) {
                snapshot = await native.request("session.fork", { entryId, path: join(path, `fork-${++sequence}.jsonl`) });
            },
            getEntry: (id: string) => snapshot.entries.find((entry: { id: string }) => entry.id === id),
            buildSessionContext: () => ({ messages: snapshot.messages }),
        };
    },
};
