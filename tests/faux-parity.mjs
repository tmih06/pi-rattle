import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const pi = process.env.PI_ROOT ?? "../pi";
const { fauxProvider, fauxAssistantMessage } = await import(
    pathToFileURL(resolve(pi, "packages/ai/src/providers/faux.ts"))
);
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const first = fauxAssistantMessage("first", { timestamp: 1 });
const second = fauxAssistantMessage("second", { timestamp: 2 });
const third = fauxAssistantMessage("third", { timestamp: 3 });

for (const options of [{}, {
    provider: "fixture",
    models: [{ id: "first", reasoning: true, contextWindow: 4096 }, { id: "second", name: "Second", input: ["text"] }],
}]) {
    const native = new NativeSimulation(binary, process.cwd());
    const upstream = fauxProvider({ ...options, api: "faux" });
    try {
        await native.hello();
        await native.request("init", options);
        const models = JSON.parse(JSON.stringify(upstream.models));
        assert.deepEqual(await native.request("models.list"), models);
        for (const model of models) {
            assert.deepEqual(await native.request("models.get", { provider: model.provider, id: model.id }), model);
        }
        assert.equal(await native.request("models.get", { id: "unknown" }), null);
        await native.request("faux.setResponses", [third]);
        await assert.rejects(native.request("faux.setResponses", {}), /responses must be an array/);
        assert.equal(await native.request("faux.pending"), 1);
        await native.request("faux.setResponses", [first]);
        await native.request("faux.appendResponses", [second]);
        assert.equal(await native.request("faux.pending"), 2);
        assert.deepEqual(await native.request("faux.next"), first);
        assert.equal(await native.request("faux.pending"), 1);
        assert.deepEqual(await native.request("faux.next"), second);
        await assert.rejects(native.request("faux.next"), /No more faux responses queued/);
        assert.equal(await native.request("faux.pending"), 0);
        assert.equal(await native.request("faux.calls"), 3);

        let callbackArgs;
        native.callbacks.set(1, async (...args) => {
            callbackArgs = args;
            return third;
        });
        await native.request("faux.setResponses", [{ callback: 1 }]);
        const prompt = native.request("session.prompt", ["describe", {
            images: [{ type: "image", mimeType: "image/png", data: "ZmFrZQ==" }],
        }]);
        const pending = native.request("faux.pending");
        const snapshot = await prompt;
        assert.equal(await pending, 0);
        const [context, streamOptions, state, model] = callbackArgs;
        assert.deepEqual(context.messages.at(-1).content, [
            { type: "text", text: "describe" },
            { type: "image", mimeType: "image/png", data: "ZmFrZQ==" },
        ]);
        assert.equal(streamOptions, null);
        assert.equal(state.callCount, 4);
        assert.deepEqual(model, models[0]);
        assert.deepEqual(snapshot.messages.at(-1).content, third.content);
    } finally {
        await native.close();
    }
}
console.log("Faux fixtures: model registry, FIFO, and response callbacks passed");
