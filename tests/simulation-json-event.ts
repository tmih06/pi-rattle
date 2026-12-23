import { tmpdir } from "node:os";
import { NativeSimulation } from "./simulation-client.mjs";

const connections = new WeakMap<object, Promise<NativeSimulation>>();

export async function toJsonEvent(event: unknown) {
    return request("events.toJson", event);
}

export async function convertToLlm(messages: unknown) {
    return request("messages.toLlm", messages);
}

async function request(method: string, payload: unknown) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native JSON event projection used outside a test");
    let connection = connections.get(state);
    if (!connection) {
        const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, tmpdir());
        state.sessions.push(native);
        state.cleanups.push(() => native.close());
        connection = native.hello().then(() => native);
        connections.set(state, connection);
    }
    return (await connection).request(method, payload);
}
