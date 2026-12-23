import { beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";
import { nativeEvidence } from "./simulation-native-evidence.mjs";

const key = Symbol.for("pi-rattle.simulation.case");
const replacements = new Set(["./harness.ts", "./simulation-find.ts", "./simulation-session-discovery.ts",
    "./simulation-cli.ts", "./simulation-settings.ts", "./simulation-bash.ts", "./simulation-session-fork.ts",
    "./simulation-inline-extensions.ts", "./simulation-resources.ts", "./simulation-rpc-extension.ts",
    "./simulation-runtime-fork.ts", "./simulation-extension-tools.ts", "./simulation-print-extension.ts",
    "./simulation-model-selector.ts", "./simulation-login.ts", "./simulation-transcript.ts",
    "./simulation-interactive-shutdown.ts", "./simulation-native-cases.ts"].map((path) =>
    fileURLToPath(new URL(path, import.meta.url))));

beforeEach(async ({ task }) => {
    const probe = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    try {
        await probe.hello();
    } finally {
        await probe.close();
    }
    const file = task.file.filepath;
    const imports = readFileSync(file, "utf8").matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g);
    if (![...imports].some(([, specifier]) => replacements.has(resolve(dirname(file), specifier)))) {
        throw new Error("Unsupported native simulation: case file uses no native adapter");
    }
    Reflect.set(globalThis, key, { sessions: [], cleanups: [] });
});

afterEach(async ({ task }) => {
    const state = Reflect.get(globalThis, key);
    Reflect.deleteProperty(globalThis, key);
    if (!state) return;
    try {
        await Promise.all(state.cleanups.map((cleanup: () => Promise<void>) => cleanup()));
    } finally {
        if (state.sessions.length === 0) {
            throw new Error("Unsupported native simulation: case did not use a native adapter");
        }
        if (!state.sessions.some((native: Pick<NativeSimulation, "operations">) => native.operations > 0)) {
            throw new Error("Unsupported native simulation: no native operation completed");
        }
        const evidence = nativeEvidence(basename(task.file.filepath), task.name);
        for (const method of Array.isArray(evidence) ? evidence : evidence ? [evidence] : []) {
            if (!state.sessions.some((native: Pick<NativeSimulation, "replies">) => native.replies.has(method))) {
                throw new Error(`Native evidence missing: ${method} did not receive a reply`);
            }
        }
    }
});
