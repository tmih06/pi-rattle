import { beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const key = Symbol.for("pi-rattle.simulation.case");
const replacement = fileURLToPath(new URL("./harness.ts", import.meta.url));

beforeEach(async ({ task }) => {
    const probe = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    try {
        await probe.hello();
    } finally {
        await probe.close();
    }
    const file = task.file.filepath;
    const imports = readFileSync(file, "utf8").matchAll(/from\s+["'](\.{1,2}\/[^"']*harness\.ts)["']/g);
    if (![...imports].some(([, specifier]) => resolve(dirname(file), specifier) === replacement)) {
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
        if (state.sessions.length === 0) {
            throw new Error("Unsupported native simulation: case did not use the replacement harness");
        }
        if (!state.sessions.some((native: NativeSimulation) => native.operations > 0)) {
            throw new Error("Unsupported native simulation: no native session operation completed");
        }
    }
});
