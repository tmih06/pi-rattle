import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

// Classifies every string literal of Pi's own overflow and retry tests with both implementations.
const pi = resolve(process.env.PI_ROOT ?? "../pi");
const load = (path) => import(pathToFileURL(join(pi, "packages/ai/dist/utils", path)).href);
const { isContextOverflow } = await load("overflow.js");
const { isRetryableAssistantError } = await load("retry.js");
const messages = new Set(["", "413", "413 no body", "400 (no body)", "4130 bytes", "xrequest_too_large", "id 15020"]);
for (const file of ["overflow", "retry", "github-copilot-request-size-overflow", "openai-completions-retry"]) {
    const source = readFileSync(join(pi, `packages/ai/test/${file}.test.ts`), "utf8");
    for (const [literal] of source.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g)) {
        messages.add(Function(`return ${literal}`)());
    }
}
const native = new NativeSimulation(resolve(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), process.cwd());
await native.hello();
let count = 0;
for (const errorMessage of messages) {
    for (const provider of ["openai", "cerebras"]) {
        const message = { role: "assistant", stopReason: "error", errorMessage, provider };
        assert.deepEqual(await native.request("errors.classify", { message: errorMessage, provider }),
            { overflow: isContextOverflow(message), transient: isRetryableAssistantError(message) }, errorMessage);
        count++;
    }
}
await native.close();
console.log(`${count} provider error classifications match Pi`);
