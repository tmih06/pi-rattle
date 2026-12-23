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
console.log(`${count} provider error classifications match Pi`);

// Damages JSON texts and compares what JSON.parse says about them, as models read it after a malformed tool call.
await native.request("init", {});
let seed = Number(process.env.SEED ?? 3);
const random = (limit) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % limit;
};
const texts = ['{"a": 1, "b": [true, false, null], "c": {"d": "x\\n\\u00e9"}}', '[1,2.5,-3e+10,"é😀"]', '{"path":"a.txt"}',
    '\n{\r\n "a":\r"b",\n"q": "zzzzzzzzzzzzzzzzzz"}', '"x"', "-1", "{}", "undefined", "NaN", "[object Object]", "true", '{"a":{"b":{"c":[[[]]]}}}'];
const parts = ['"', ",", "{", "}", "[", "]", ":", "x", "0", "1", "-", ".", "e", "\\", "\\u12", "\\q", "\n", "\r\n", "\t", "é", "😀", " ", "t", "nul",
    "\u2028", "'", "\u0001"];
const damaged = new Set();
while (damaged.size < 8000) {
    let text = texts[random(texts.length)];
    for (let changes = random(3); changes >= 0; changes--) {
        const at = random(text.length + 1);
        const rest = random(2) ? parts[random(parts.length)] + text.slice(at) : random(2) ? "" : text.slice(at + 1 + random(3));
        text = text.slice(0, at) + rest;
    }
    if (text.isWellFormed()) damaged.add(text);
}
await Promise.all([...damaged].map(async (text) => {
    let problem = null;
    try { JSON.parse(text); } catch (error) { problem = error.message.toWellFormed(); }
    assert.equal(await native.request("json.describe", text), problem, JSON.stringify(text));
}));
await native.close();
console.log(`${damaged.size} JSON.parse messages match`);
