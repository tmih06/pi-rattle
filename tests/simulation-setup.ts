import { beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { NativeSimulation } from "./simulation-client.mjs";

const key = Symbol.for("pi-rattle.simulation.case");

beforeEach(async ({ task }) => {
    const probe = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    try {
        await probe.hello();
    } finally {
        await probe.close();
    }
    const file = readFileSync(task.file.filepath, "utf8");
    if (!/from\s+["']\.\/harness\.ts["']/.test(file)) {
        throw new Error("Unsupported native simulation: case file uses no replaceable harness");
    }
    Reflect.set(globalThis, key, { sessions: [], cleanups: [] });
});

afterEach(async () => {
    const state = Reflect.get(globalThis, key);
    Reflect.deleteProperty(globalThis, key);
    if (!state) return;
    try {
        await Promise.all(state.cleanups.map((cleanup: () => Promise<void>) => cleanup()));
    } finally {
        if (!state.sessions.some((native: NativeSimulation) => native.operations > 0)) {
            throw new Error("Unsupported native simulation: no native session operation completed");
        }
    }
});
