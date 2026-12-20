import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptOptions } from "../../src/core/agent-session.ts";
import type { Harness, HarnessOptions } from "./harness-fixtures.ts";
import { NativeSimulation } from "./simulation-client.mjs";

export {
    createTestUiContext, getAssistantTexts, getMessageText, getToolResult, getUserTexts,
} from "./harness-fixtures.ts";
export type { Harness, HarnessOptions } from "./harness-fixtures.ts";

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native simulation harness used outside a test");
    const tempDir = mkdtempSync(join(tmpdir(), "pi-rattle-suite-"));
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, tempDir);
    state.sessions.push(native);
    let write = Promise.resolve<unknown>(undefined);
    let closing: Promise<void> | undefined;
    function cleanup() {
        return closing ??= (async () => {
            try {
                await write;
            } finally {
                try {
                    await native.close();
                } finally {
                    rmSync(tempDir, { recursive: true, force: true });
                }
            }
        })();
    }
    state.cleanups.push(cleanup);
    await native.hello();
    await native.request("init", {
        provider: options.provider,
        models: options.models,
        settings: options.settings,
        initialActiveToolNames: options.initialActiveToolNames,
        allowedToolNames: options.allowedToolNames,
        excludedToolNames: options.excludedToolNames,
        withConfiguredAuth: options.withConfiguredAuth,
    });
    if (options.tools || options.extensionFactories || options.resourceLoader || options.sessionManager || options.modelsJson) {
        throw new Error("Unsupported native simulation: custom harness fixtures");
    }
    const events: Harness["events"] = [];
    const listeners = new Set<(event: Harness["events"][number]) => void>();
    let messages: Harness["session"]["messages"] = [];
    let pending = 0;
    let isIdle = true;
    let isRetrying = false;
    let onStarted: (() => void) | undefined;
    const faux = { state: { callCount: 0 } };
    native.onEvent = (event: Harness["events"][number]) => {
        if (event.type === "agent_start") {
            isIdle = false;
            onStarted?.();
            onStarted = undefined;
        }
        if (event.type === "auto_retry_start") isRetrying = true;
        if (event.type === "auto_retry_end") isRetrying = false;
        if (event.type === "agent_settled") isIdle = true;
        if (event.type === "message_end") messages = [...messages, event.message];
        events.push(event);
        for (const listener of listeners) listener(event);
    };
    let nextCallback = 0;
    function enqueue(method: string, responses: Parameters<Harness["setResponses"]>[0]) {
        const steps = responses.map((response) => {
            if (typeof response !== "function") return response;
            const callback = ++nextCallback;
            native.callbacks.set(callback, (...args: Parameters<typeof response>) => {
                native.callbacks.delete(callback);
                if (args[1] === null) args[1] = undefined;
                return response(...args);
            });
            return { callback };
        });
        write = write.then(() => {
            return native.request(method, steps);
        });
        void write.catch(() => {});
    }
    function prompt(input: string, options?: PromptOptions) {
        const result = write.then(async () => {
            if (isIdle) {
                isIdle = false;
                onStarted = () => options?.preflightResult?.("started");
            }
            const snapshot = await native.request("session.prompt", [input, options]).catch((error) => {
                if (onStarted) {
                    onStarted = undefined;
                    isIdle = true;
                }
                throw error;
            });
            if (snapshot.queued) {
                options?.preflightResult?.("queued");
                return;
            }
            messages = snapshot.messages;
            pending = snapshot.pending;
            faux.state.callCount = snapshot.calls;
        });
        void result.catch(() => {});
        return result;
    }
    const session = new Proxy({}, {
        get(_target, key) {
            if (typeof key !== "string") return undefined;
            if (key === "then") return undefined;
            if (key === "prompt") return prompt;
            if (key === "messages") return messages;
            if (key === "isIdle") return isIdle;
            if (key === "isRetrying") return isRetrying;
            if (key === "abortRetry") return () => { void native.request("session.abortRetry").catch(() => {}); };
            if (key === "abort") return () => native.request("session.abort");
            if (key === "subscribe") return (listener: (event: Harness["events"][number]) => void) => {
                listeners.add(listener);
                return () => { listeners.delete(listener); };
            };
            return async (...args: unknown[]) => {
                await write;
                return native.request(`session.${key}`, args);
            };
        },
    });
    const supported = {
        session, tempDir, faux,
        events,
        eventsOfType: (type: string) => events.filter((event) => event.type === type),
        getPendingResponseCount: () => pending,
        setResponses: (responses: Parameters<Harness["setResponses"]>[0]) => enqueue("faux.setResponses", responses),
        appendResponses: (responses: Parameters<Harness["appendResponses"]>[0]) => enqueue("faux.appendResponses", responses),
        cleanup: () => { void cleanup().catch(() => {}); },
    };
    return new Proxy(supported, {
        get(target, key) {
            if (key === "then") return undefined;
            if (key in target) return Reflect.get(target, key);
            throw new Error(`Unsupported native simulation: harness.${String(key)}`);
        },
    }) as unknown as Harness;
}
