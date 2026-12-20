import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const pi = process.env.PI_ROOT ?? "../pi";
const { SseDecoder } = await import(pathToFileURL(resolve(pi, "packages/ai/src/utils/sse.ts")));
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), process.cwd());
const encoder = new TextEncoder();
const payloads = ["\n", "\r", "\r\n"].map((separator) =>
    encoder.encode([": comment", "event: delta", 'data: {"a":', 'data:  "é"}', "", "data: tail"].join(separator)));
payloads.push(
    encoder.encode("\uFEFFevent:\n\n: keepalive\n\nevent: named\n\ndata\n\n"),
    Uint8Array.of(...encoder.encode("data: "), 0xf0, 0x9f, 13, 10, 13, 10),
);
let count = 0;
try {
    await native.hello();
    await native.request("init", {});
    for (const bytes of payloads) {
        for (let size = 1; size <= bytes.length; size++) {
            const expected = new SseDecoder();
            for (let offset = 0; offset < bytes.length; offset += size) {
                const chunk = bytes.subarray(offset, offset + size);
                assert.deepEqual(await native.request("sse.push", [...chunk]), expected.push(chunk));
            }
            assert.deepEqual(await native.request("sse.end"), expected.end());
            count++;
        }
    }
} finally {
    await native.close();
}
console.log(`SSE differential: ${count} chunk patterns passed`);
