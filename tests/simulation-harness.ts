import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentToolCall, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { PromptOptions } from "../../src/core/agent-session.ts";
import type { ExtensionAPI, SessionBeforeCompactEvent, SessionBeforeCompactResult } from "../../src/core/extensions/types.ts";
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
        customTools: options.tools !== undefined,
        sequentialTools: options.tools?.filter((tool) => tool.executionMode === "sequential").map((tool) => tool.name),
    });
    if (options.resourceLoader || options.sessionManager || options.modelsJson) {
        const kinds = ["resourceLoader", "sessionManager", "modelsJson"] as const;
        throw new Error(`Unsupported native simulation: custom harness fixtures (${kinds.filter((kind) => options[kind] !== undefined).join(", ")})`);
    }
    let journal = await native.request("session.open", { path: join(tempDir, "session.jsonl") });
    type MessageEntry = {
        type: "message"; id: string; parentId: string | null; timestamp: string;
        message: Parameters<Harness["sessionManager"]["appendMessage"]>[0];
    };
    const pendingEntries = new Map<string, MessageEntry>();
    const entries = () => [...journal.entries, ...pendingEntries.values()];
    const leafId = () => Array.from(pendingEntries.keys()).at(-1) ?? journal.leafId;
    const models: Harness["models"] = await native.request("models.list");
    const getModel = (id?: string) => id === undefined ? models[0] : models.find((model) => model.id === id);
    let model = models[0];
    const tools = new Map(options.tools?.map((tool) => [tool.name, tool]));
    native.onTool = (call: AgentToolCall, signal: AbortSignal, onUpdate: AgentToolUpdateCallback) => {
        const tool = tools.get(call.name);
        if (!tool || options.excludedToolNames?.includes(call.name) ||
            (options.allowedToolNames && !options.allowedToolNames.includes(call.name)) ||
            (options.initialActiveToolNames && !options.initialActiveToolNames.includes(call.name))) {
            throw new Error(`Tool ${call.name} not found`);
        }
        const prepared = tool.prepareArguments ? { ...call, arguments: tool.prepareArguments(call.arguments) } : call;
        return tool.execute(call.id, validateToolArguments(tool, prepared), signal, onUpdate);
    };
    const events: Harness["events"] = [];
    const listeners = new Set<(event: Harness["events"][number]) => void>();
    let messages: Harness["session"]["messages"] = [];
    const agent = {
        state: {
            get messages() { return messages; },
            set messages(next: Harness["session"]["messages"]) {
                messages = next;
                const snapshot = structuredClone(next);
                write = write.then(() => native.request("session.replaceMessages", snapshot));
                void write.catch(() => {});
            },
        },
    };
    let lastAssistantText: string | undefined;
    let pending = 0;
    let isStreaming = false;
    let isCompacting = false;
    let compactionSignal: AbortController | undefined;
    let compactionRun: Promise<unknown> | undefined;
    let isRetrying = false;
    let retryAttempt = 0;
    let steering: readonly string[] = [];
    let followUp: readonly string[] = [];
    let onStarted: (() => void) | undefined;
    const faux = { state: { callCount: 0 } };
    native.onEvent = (event: Harness["events"][number]) => {
        if (event.type === "agent_start") {
            isStreaming = true;
            onStarted?.();
            onStarted = undefined;
        }
        if (event.type === "auto_retry_start") {
            isRetrying = true;
            retryAttempt = event.attempt;
        }
        if (event.type === "auto_retry_end") {
            isRetrying = false;
            retryAttempt = 0;
        }
        if (event.type === "agent_settled") isStreaming = false;
        if (event.type === "compaction_start") {
            isCompacting = true;
            compactionSignal = new AbortController();
        }
        if (event.type === "compaction_end") {
            isCompacting = false;
            compactionSignal = undefined;
        }
        if (event.type === "queue_update") {
            steering = event.steering;
            followUp = event.followUp;
        }
        if (event.type === "message_end") messages = [...messages, event.message];
        events.push(event);
        for (const listener of listeners) listener(event);
    };
    let nextCallback = 0;
    if (options.extensionFactories) {
        type Handler = (event: SessionBeforeCompactEvent, context: unknown) =>
            SessionBeforeCompactResult | undefined | Promise<SessionBeforeCompactResult | undefined>;
        const handlers = new Set<Handler>();
        const fixtureAPI = new Proxy({
            on(event: string, handler: Handler) {
                if (event !== "session_before_compact") throw new Error(`Unsupported native simulation: extension hook ${event}`);
                handlers.add(handler);
                return () => { handlers.delete(handler); };
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: extension API ${String(key)}`);
            },
        }) as unknown as ExtensionAPI;
        for (const input of options.extensionFactories) {
            await (typeof input === "function" ? input : input.factory)(fixtureAPI);
        }
        if (handlers.size > 0) {
            const id = ++nextCallback;
            native.callbacks.set(id, async (input: Omit<SessionBeforeCompactEvent, "signal">) => {
                const signal = compactionSignal?.signal;
                if (!signal || signal.aborted) return { cancel: true };
                const event = { ...input, customInstructions: input.customInstructions ?? undefined, signal };
                const context = new Proxy({}, {
                    get(_target, key) {
                        throw new Error(`Unsupported native simulation: extension context ${String(key)}`);
                    },
                });
                let result: SessionBeforeCompactResult | null = null;
                for (const handler of [...handlers]) {
                    const returned = await handler(event, context);
                    if (returned?.cancel) return returned;
                    if (returned) result = returned;
                }
                return result;
            });
            await native.request("extension.setCompactionHooks", { session_before_compact: id });
        }
    }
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
        const result = nextTurn().then(async () => {
            await write;
            if (!isStreaming) {
                isStreaming = true;
                onStarted = () => options?.preflightResult?.("started");
            }
            const snapshot = await native.request("session.prompt", [input, options]).catch((error) => {
                if (onStarted) {
                    onStarted = undefined;
                    isStreaming = false;
                }
                if (error instanceof Error && error.message.startsWith("Native AUTH:")) {
                    throw new Error(`No API key found for ${model.provider}.`);
                }
                throw error;
            });
            if (snapshot.queued) {
                options?.preflightResult?.("queued");
                return "queued";
            }
            messages = snapshot.messages;
            journal = snapshot.session;
            pending = snapshot.pending;
            faux.state.callCount = snapshot.calls;
            lastAssistantText = snapshot.lastAssistantText ?? undefined;
        });
        void result.catch(() => {});
        return result;
    }
    const session = new Proxy({}, {
        get(_target, key) {
            if (typeof key !== "string") return undefined;
            if (key === "then") return undefined;
            if (key === "prompt") return prompt;
            if (key === "sendUserMessage") return async (
                content: Parameters<Harness["session"]["sendUserMessage"]>[0],
                options?: Parameters<Harness["session"]["sendUserMessage"]>[1],
            ) => {
                if (typeof content === "string") {
                    await prompt(content, { streamingBehavior: options?.deliverAs,
                        expandPromptTemplates: options?.expandPromptTemplates ?? false, source: "extension" });
                } else {
                    const text: string[] = [];
                    const images: NonNullable<PromptOptions["images"]> = [];
                    for (const part of content) {
                        if (part.type === "text") text.push(part.text);
                        else images.push(part);
                    }
                    await prompt(text.join("\n"), { images: images.length ? images : undefined,
                        streamingBehavior: options?.deliverAs,
                        expandPromptTemplates: options?.expandPromptTemplates ?? false, source: "extension" });
                }
            };
            if (key === "messages") return messages;
            if (key === "agent") return agent;
            if (key === "getLastAssistantText") return () => lastAssistantText;
            if (key === "refreshContext") return () => {
                write = write.then(async () => {
                    journal = await native.request("session.refreshContext");
                    messages = journal.messages;
                    lastAssistantText = journal.lastAssistantText ?? undefined;
                });
                void write.catch(() => {});
            };
            if (key === "model") return model;
            if (key === "compact") return async (instructions?: string) => {
                await write;
                if (isStreaming) await native.request("session.abort");
                try {
                    const run = native.request("session.summarize", { instructions });
                    compactionRun = run;
                    const snapshot = await run;
                    journal = snapshot.session;
                    messages = journal.messages;
                    pending = snapshot.pending;
                    faux.state.callCount = snapshot.calls;
                    lastAssistantText = snapshot.lastAssistantText ?? undefined;
                    return snapshot.result;
                } catch (error) {
                    if (error instanceof Error && error.message.startsWith("Native AUTH:")) {
                        throw new Error(`No API key found for ${model.provider}.`);
                    }
                    throw error;
                } finally {
                    compactionRun = undefined;
                }
            };
            if (key === "executeBash") return async (
                command: string,
                onChunk?: (chunk: string) => void,
                options?: { excludeFromContext?: boolean; id?: string; operations?: unknown },
            ) => {
                if (onChunk || options?.operations || options?.id !== undefined) {
                    throw new Error("Unsupported native simulation: streaming or custom bash operations");
                }
                await write;
                const snapshot = await native.request("session.executeBash", { command, excludeFromContext: options?.excludeFromContext });
                journal = snapshot.session;
                messages = snapshot.messages;
                return snapshot.result;
            };
            if (key === "setModel") return async (requested: typeof model, options?: { persist?: boolean }) => {
                if (options?.persist) throw new Error("Unsupported native simulation: persisted model defaults");
                await write;
                try {
                    journal = await native.request("session.setModel", { provider: requested.provider, id: requested.id });
                    model = requested;
                } catch (error) {
                    if (error instanceof Error && error.message.startsWith("Native AUTH:")) {
                        throw new Error(`No API key for ${requested.provider}/${requested.id}`);
                    }
                    throw error;
                }
            };
            if (key === "isStreaming") return isStreaming;
            if (key === "isCompacting") return isCompacting;
            if (key === "isIdle") return !isStreaming && !isCompacting;
            if (key === "isRetrying") return isRetrying;
            if (key === "retryAttempt") return retryAttempt;
            if (key === "steer" || key === "followUp") return (input: string, images: PromptOptions["images"]) =>
                prompt(input, { images, streamingBehavior: key });
            if (key === "getSteeringMessages") return () => steering;
            if (key === "getFollowUpMessages") return () => followUp;
            if (key === "pendingMessageCount") return steering.length + followUp.length;
            if (key === "setSteeringMode" || key === "setFollowUpMode") return (mode: string) => {
                write = write.then(() => native.request(`session.${key}`, [mode]));
                void write.catch(() => {});
            };
            if (key === "abortRetry") return () => { void native.request("session.abortRetry").catch(() => {}); };
            if (key === "abortCompaction") return () => {
                void native.request("session.abortCompaction").catch(() => {});
                compactionSignal?.abort();
            };
            if (key === "abort") return async () => {
                const pendingCompaction = compactionRun;
                const abort = native.request("session.abort");
                compactionSignal?.abort();
                await abort;
                await pendingCompaction?.catch(() => {});
            };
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
        session, tempDir, faux, models, getModel,
        settingsManager: new Proxy({
            applyOverrides: (overrides: Parameters<Harness["settingsManager"]["applyOverrides"]>[0]) => {
                for (const [key, value] of Object.entries(overrides)) {
                    const fields = key === "compaction" ? ["enabled", "reserveTokens", "keepRecentTokens"] :
                        key === "retry" ? ["enabled", "maxRetries", "baseDelayMs", "maxAgentDelayMs"] : undefined;
                    if (!fields || !value || typeof value !== "object" ||
                        Object.keys(value).some((field) => !fields.includes(field))) {
                        throw new Error(`Unsupported native simulation: settings override ${key}`);
                    }
                }
                write = write.then(() => native.request("session.applySettings", overrides));
                void write.catch(() => {});
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: settingsManager.${String(key)}`);
            },
        }),
        sessionManager: new Proxy({
            getSessionId: () => journal.header.id,
            getSessionFile: () => undefined,
            getHeader: () => journal.header,
            getLeafId: leafId,
            getLeafEntry: () => entries().find((entry: { id: string }) => entry.id === leafId()),
            getEntry: (id: string) => entries().find((entry: { id: string }) => entry.id === id),
            getEntries: entries,
            getEntryCount: () => entries().length,
            buildSessionContext: () => ({
                messages: [...journal.messages, ...Array.from(pendingEntries.values(), (entry) => entry.message)],
                thinkingLevel: "off",
                model: journal.model,
            }),
            appendMessage: (message: Parameters<Harness["sessionManager"]["appendMessage"]>[0]) => {
                let id: string;
                do { id = randomUUID().replaceAll("-", "").slice(0, 8); }
                while (pendingEntries.has(id) || journal.entries.some((entry: { id: string }) => entry.id === id));
                message = structuredClone(message);
                pendingEntries.set(id, { type: "message", id, parentId: leafId(), timestamp: new Date().toISOString(), message });
                write = write.then(async () => {
                    journal = await native.request("session.appendMessage", { entryId: id, message });
                    pendingEntries.delete(id);
                });
                void write.catch(() => {});
                return id;
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: sessionManager.${String(key)}`);
            },
        }),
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
