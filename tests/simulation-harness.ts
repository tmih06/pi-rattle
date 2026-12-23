import { getPackageDir } from "../../src/config.ts";
import { createAssistantMessageEventStream, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { runToolCall } from "@earendil-works/pi-agent-core";
import type { AgentToolCall, AgentToolUpdateCallback, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionBindings, PromptOptions } from "../../src/core/agent-session.ts";
import type { BashResult } from "../../src/core/bash-executor.ts";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, ExtensionAPI, ExtensionToolContext, MessageEndEvent, MessageEndEventResult, MessageStartEvent, SessionBeforeCompactEvent, SessionBeforeCompactResult, SessionCompactEvent, SessionCompactFailedEvent, SessionShutdownEvent, SessionStartEvent, ToolLoadout } from "../../src/core/extensions/types.ts";
import type { ExtensionCommandContext, ExtensionError, InputEvent, InputEventResult, McpServersChangeEvent, PendingNamespace, ToolCallEvent, ToolCallEventResult, ToolRendererResolver, ToolRenderers, ToolResultEvent, ToolResultEventResult, TurnStartEvent } from "../../src/core/extensions/types.ts";
import type { AgentSettledEvent, SessionBeforeTreeEvent, SessionBeforeTreeResult, SessionTreeEvent } from "../../src/core/extensions/types.ts";
import type { AgentBeforeSettleEvent, AgentEndEvent, AgentStartEvent, CustomMessageEntryDraft, SessionBoundaryDraft, TurnEndEvent, TurnEndEventResult } from "../../src/core/extensions/types.ts";
import type { ContextEvent, ContextEventResult, ContextWithSystemEvent, ModelSelectEvent, UserBashEvent, UserBashEventResult } from "../../src/core/extensions/types.ts";
import { NestedToolCallRunner } from "../../src/core/nested-tool-calls.ts";
import { combineUsage } from "../../src/core/usage-totals.ts";
import type { ModelRouteRequest } from "../../src/core/virtual-models.ts";
import { createToolNameMatcher, isMcpToolName, type RegisteredMcpServer, validateMcpServerConfig } from "../../src/core/mcp-servers.ts";
import { buildSystemPrompt, buildSystemPromptSections, diffSystemPromptSections, normalizeBuildSystemPromptOptions } from "../../src/core/system-prompt.ts";
import { allToolNames, createToolDefinition } from "../../src/core/tools/index.ts";
import { wrapToolDefinition } from "../../src/core/tools/tool-definition-wrapper.ts";
import type { Harness, HarnessOptions } from "./harness-fixtures.ts";
import { createTestUiContext, getMessageText } from "./harness-fixtures.ts";
import { NativeSimulation } from "./simulation-client.mjs";

export {
    createTestUiContext, getAssistantTexts, getMessageText, getToolResult, getUserTexts,
} from "./harness-fixtures.ts";
export type { Harness, HarnessOptions } from "./harness-fixtures.ts";

export async function createHarness(options: HarnessOptions & { nativeCodemode?: boolean; nativeMcpServers?: Record<string, object>; nativeMcpAutoEnableCodemode?: boolean; nativeMcpAllowSearch?: boolean; nativeMcpBackground?: boolean; nativeMcpStartupWaitMs?: number } = {}): Promise<Harness> {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native simulation harness used outside a test");
    const tempDir = mkdtempSync(join(tmpdir(), "pi-rattle-suite-"));
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, tempDir, { ...process.env, PI_PACKAGE_DIR: getPackageDir() });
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
    const modelsPath = options.modelsJson === undefined ? undefined : join(tempDir, "models.json");
    if (modelsPath) writeFileSync(modelsPath, JSON.stringify(options.modelsJson));
    await native.request("init", {
        modelsPath,
        authPath: join(tempDir, "auth.json"),
        provider: options.provider,
        models: options.models,
        settings: options.settings,
        initialActiveToolNames: options.initialActiveToolNames,
        allowedToolNames: options.allowedToolNames,
        excludedToolNames: options.excludedToolNames,
        withConfiguredAuth: options.withConfiguredAuth,
        customTools: options.tools !== undefined,
        fixtureTools: options.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })),
        sequentialTools: options.tools?.filter((tool) => tool.executionMode === "sequential").map((tool) => tool.name),
    });
    const resources = options.resourceLoader;
    // The session's own loader: reading extensions, skills and prompts again is what a reload does.
    const defaultLoader = { reload: async () => { await installExtensions(true); } };
    const fixtureExtensions = resources?.getExtensions();
    if (fixtureExtensions?.extensions.length || fixtureExtensions?.errors.length) {
        const kinds = ["resourceLoader", "sessionManager"] as const;
        throw new Error(`Unsupported native simulation: custom harness fixtures (${kinds.filter((kind) => options[kind] !== undefined).join(", ")})`);
    }
    const sessionPath = join(tempDir, "session.jsonl");
    const fixture = options.sessionManager;
    function writeFixture(manager: NonNullable<typeof fixture>) {
        writeFileSync(sessionPath, [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
            { mode: 0o600 });
    }
    if (fixture) writeFixture(fixture);
    let journal = await native.request("session.open", { path: sessionPath, ...(fixture && { leafId: fixture.getLeafId() }) });
    let nativeMcpTools: {
        all: ReturnType<Harness["session"]["getAllTools"]>; active: string[]; callable: string[];
        modelTools: Harness["session"]["agent"]["state"]["tools"]; warning: string | null; schemaWarning: string | null;
    } | undefined =
        options.nativeMcpServers && await native.request("session.configureMcpTools", {
            servers: options.nativeMcpServers, allowed: options.allowedToolNames?.join(","),
            excluded: options.excludedToolNames?.join(","), autoEnableCodemode: options.nativeMcpAutoEnableCodemode,
            allowSearch: options.nativeMcpAllowSearch, background: options.nativeMcpBackground,
            startupWaitMs: options.nativeMcpStartupWaitMs,
        });
    type SessionEntry = ReturnType<Harness["sessionManager"]["getEntries"]>[number];
    const pendingEntries = new Map<string, SessionEntry>();
    const pendingAppends = new Map<string, [string, unknown]>();
    let pendingLeaf: { id: string | null } | undefined;
    const entries = () => [...journal.entries, ...pendingEntries.values()];
    const leafId = () => pendingLeaf ? pendingLeaf.id : journal.leafId;
    const getSessionName = () => {
        const entry = entries().findLast((entry) => entry.type === "session_info");
        return entry?.type === "session_info" ? entry.name?.trim() || undefined : undefined;
    };
    function getBranch(fromId?: string) {
        const byId = new Map<string, SessionEntry>(entries().map((entry: SessionEntry) => [entry.id, entry]));
        const branch: SessionEntry[] = [];
        for (let entry = byId.get(fromId ?? leafId()); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
            branch.push(entry);
        }
        return branch.reverse();
    }
    function appendEntry(method: string, makeEntry: (base: Pick<SessionEntry, "id" | "parentId" | "timestamp">) => SessionEntry, params: object) {
        let id: string;
        do { id = randomUUID().replaceAll("-", "").slice(0, 8); }
        while (pendingEntries.has(id) || journal.entries.some((entry: SessionEntry) => entry.id === id));
        pendingEntries.set(id, makeEntry({ id, parentId: leafId(), timestamp: new Date().toISOString() }));
        pendingAppends.set(id, [method, { entryId: id, ...params }]);
        const leaf = pendingLeaf = { id };
        write = write.then(async () => {
            journal = await native.request(method, { entryId: id, ...params });
            pendingEntries.delete(id);
            pendingAppends.delete(id);
            if (pendingLeaf === leaf) pendingLeaf = undefined;
        });
        void write.catch(() => {});
        return id;
    }
    /** Replays appends that are still in flight into a second native journal, for callers that need the context synchronously. */
    function projectPendingEntries() {
        const directory = mkdtempSync(join(tempDir, "projection-"));
        const path = join(directory, "session.jsonl");
        writeFileSync(path, [journal.header, ...journal.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
        const requests: [string, unknown][] = [["hello", 1], ["init", { authPath: join(directory, "auth.json") }],
            ["session.open", { path, leafId: journal.leafId }], ...pendingAppends.values()];
        const { stdout } = spawnSync(process.env.PI_RATTLE_SIMULATION!, [], { cwd: directory, encoding: "utf8",
            input: requests.map(([method, params], id) => JSON.stringify({ id, method, params }) + "\n").join("") });
        const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));
        const failed = replies.find(({ error }) => error);
        if (failed || replies.length !== requests.length) throw new Error(`Native projection failed: ${failed?.error.message ?? stdout}`);
        return replies.at(-1).result;
    }
    type Model = Harness["models"][number];
    type ProviderConfig = Parameters<Harness["session"]["modelRuntime"]["registerProvider"]>[1];
    type ProviderSnapshot = { id: string; name: string; baseUrl?: string; models: Model[] };
    type CatalogSnapshot = { models: Model[]; available: Model[]; providers: ProviderSnapshot[] };
    let catalog: CatalogSnapshot = await native.request("models.snapshot");
    const models = catalog.models;
    const getModel = (id?: string) => id === undefined ? models[0] : models.find((model) => model.id === id);
    const virtualModels = new Map<string, Parameters<ExtensionAPI["registerVirtualModel"]>[0]["route"]>();
    const findModel = (provider: string, id: string) =>
        catalog.models.find((candidate) => candidate.provider === provider && candidate.id === id &&
            (!("type" in candidate) || candidate.type === "chat"));
    const modelRuntime = {
        getModel: findModel,
        getAvailableSnapshot: () => catalog.available,
        async getProviderAuthStatus(id: string) {
            await write;
            return native.request("models.getProviderAuthStatus", id);
        },
        async hasConfiguredAuth(id: string) {
            return (await modelRuntime.getProviderAuthStatus(id)).configured;
        },
        getProvider(id: string) {
            const provider = catalog.providers.find((candidate) => candidate.id === id);
            if (!provider) return undefined;
            const { models, ...metadata } = provider;
            return { ...metadata, getModels: () => models.filter((model) => !("type" in model) || model.type === "chat"),
                getAllModels: () => models };
        },
        registerProvider(provider: string, config: ProviderConfig) {
            if (config.oauth?.modifyModels ||
                config.refreshModels || config.getDefaultModelId) {
                throw new Error("Unsupported native simulation: callable provider registration");
            }
            const { streamSimple, oauth, images, classifiers, ...fields } = config;
            const register = (calls: Record<string, ((...args: any[]) => Promise<unknown>) | undefined>) =>
                Object.fromEntries(Object.entries(calls).map(([api, call]) => {
                    const callback = ++nextCallback;
                    if (call) native.callbacks.set(callback, call);
                    return [api, callback];
                }));
            const classifierCallbacks = register(Object.fromEntries(Object.entries(classifiers ?? {})
                .map(([api, provider]) => [api, provider && ((...args: Parameters<typeof provider.classify>) => provider.classify(...args))])));
            const imagesCallbacks = register(Object.fromEntries(Object.entries(images ?? {})
                .map(([api, provider]) => [api, provider && ((...args: Parameters<typeof provider.generateImages>) => provider.generateImages(...args))])));
            const oauthAuth = oauth && ++nextCallback;
            const oauthRefresh = oauth && ++nextCallback;
            if (oauth && oauthAuth && oauthRefresh) {
                native.callbacks.set(oauthAuth, (credential) => ({ apiKey: oauth.getApiKey(credential) }));
                native.callbacks.set(oauthRefresh, async (credential) => ({
                    ...await oauth.refreshToken(credential, new AbortController().signal), type: "oauth",
                }));
            }
            const streamCallback = streamSimple && ++nextCallback;
            if (streamCallback && streamSimple) {
                native.callbacks.set(streamCallback, async (...args: Parameters<typeof streamSimple>) => {
                    const stream = streamSimple(...args);
                    const events = [];
                    for await (const event of stream) events.push(event);
                    return { events, result: await stream.result() };
                });
            }
            write = write.then(async () => {
                catalog = await native.request("models.registerProvider", { provider, config: {
                    ...fields, streamCallback, oauthAuth, oauthRefresh, classifierCallbacks, imagesCallbacks,
                } });
            });
            void write.catch(() => {});
        },
        registerNativeProvider(provider: Parameters<Harness["session"]["modelRuntime"]["registerNativeProvider"]>[0]) {
            if (provider.refreshModels || provider.getDefaultModelId) {
                throw new Error("Unsupported native simulation: native provider lifecycle");
            }
            const resolve = provider.auth?.apiKey?.resolve;
            const authCallback = resolve && ++nextCallback;
            if (authCallback && resolve) native.callbacks.set(authCallback, async (credential, env: Record<string, string> | null) =>
                (await resolve({
                    credential: credential ?? undefined,
                    signal: new AbortController().signal,
                    ctx: {
                        env: async (name) => env?.[name] || process.env[name],
                        fileExists: async (path) => existsSync(path === "~" ? homedir() :
                            path.startsWith("~/") ? join(homedir(), path.slice(2)) : path),
                    },
                })) ?? null);
            const oauth = provider.auth?.oauth;
            const oauthAuth = oauth && ++nextCallback;
            const oauthRefresh = oauth && ++nextCallback;
            if (oauth && oauthAuth && oauthRefresh) {
                native.callbacks.set(oauthAuth, (credential) => oauth.toAuth(credential));
                native.callbacks.set(oauthRefresh, (credential) => oauth.refresh(credential, new AbortController().signal));
            }
            const streamCallback = ++nextCallback;
            native.callbacks.set(streamCallback, async (...args: Parameters<typeof provider.streamSimple>) => {
                const stream = provider.streamSimple(...args);
                const events = [];
                for await (const event of stream) events.push(event);
                return { events, result: await stream.result() };
            });
            write = write.then(async () => {
                catalog = await native.request("models.registerProvider", { provider: provider.id, config: {
                    name: provider.name, models: provider.getAllModels?.() ?? provider.getModels(), authCallback, streamCallback,
                    oauthAuth, oauthRefresh,
                } });
            });
            void write.catch(() => {});
        },
        streamSimple(model: Model, context: unknown, options?: unknown) {
            const stream = createAssistantMessageEventStream();
            const result = write.then(() => native.request("models.streamFixture", { model, context, options })).then(({ events, result }) => {
                for (const event of events) stream.push(event);
                stream.end(result);
                return result;
            }).catch((error: unknown) => {
                reportExtensionError("provider", error, model.provider);
                stream.end();
                throw error;
            });
            void result.catch(() => {});
            stream.result = () => result;
            return stream;
        },
        unregisterProvider(provider: string) {
            write = write.then(async () => { catalog = await native.request("models.unregisterProvider", provider); });
            void write.catch(() => {});
        },
        async getAuth(target: string | Model, options?: { signal?: AbortSignal; apiKey?: string; env?: Record<string, string>; minOAuthValidityMs?: number }) {
            options?.signal?.throwIfAborted();
            // Writes queued while a compaction resolves its auth run after it, so waiting for them here would never end.
            if (!resolvingAuth) await write;
            options?.signal?.throwIfAborted();
            const model = typeof target === "string" ? undefined : target;
            return (await native.request("models.getAuth", {
                provider: typeof target === "string" ? target : target.provider,
                model: model && { id: model.id, type: "type" in model ? model.type : undefined },
                apiKey: options?.apiKey, env: options?.env, minOAuthValidityMs: options?.minOAuthValidityMs,
            })) ?? undefined;
        },
        async settleCredentialWrites() { await write; },
        async refresh(options?: { signal?: AbortSignal }) {
            await write;
            if (!options?.signal?.aborted) catalog = await native.request("models.reload");
            return { aborted: options?.signal?.aborted ?? false, errors: new Map() };
        },
    };
    let resolvingAuth = false;
    const nativeGetAuth = modelRuntime.getAuth;
    let model: Model | undefined = (journal.model && findModel(journal.model.provider, journal.model.modelId)) || models[0];
    let thinkingLevel: ThinkingLevel = journal.thinkingLevel;
    let modelSettings = { ...options.settings };
    const queueModes: { steeringMode: "all" | "one-at-a-time"; followUpMode: "all" | "one-at-a-time" } =
        await native.request("settings.getQueueModes");
    let transport: ReturnType<Harness["settingsManager"]["getTransport"]> = await native.request("settings.getTransport");
    const imageAutoResize: boolean = await native.request("settings.getImageAutoResize");
    const shellCommandPrefix: string | null = await native.request("settings.getShellCommandPrefix");
    const shellPath: string | null = await native.request("settings.getShellPath");
    let projectTrusted: boolean = await native.request("settings.getProjectTrusted");
    const thinkingBudgets = await native.request("settings.getThinkingBudgets");
    const providerRetrySettings = await native.request("settings.getProviderRetrySettings");
    let compactionSettings = await native.request("settings.getCompaction");
    function setQueueMode(method: "setSteeringMode" | "setFollowUpMode", mode: string) {
        write = write.then(async () => {
            const key = method === "setSteeringMode" ? "steeringMode" : "followUpMode";
            queueModes[key] = await native.request(`session.${method}`, [mode]);
        });
        void write.catch(() => {});
    }
    let modelThinkingLevels: Record<string, ThinkingLevel> = await native.request("settings.getAllModelThinkingLevels");
    function mutateModelThinkingLevels(method: string, provider: string, id: string, level?: ThinkingLevel) {
        write = write.then(async () => {
            modelThinkingLevels = await native.request(method, { provider, id, level });
        });
        void write.catch(() => {});
        return write;
    }
    async function applyModelChange(snapshot: {
        session: typeof journal;
        model: Model;
        thinkingLevel: ThinkingLevel;
        settings: typeof modelSettings;
        notifications: { callbacks: number[]; event: ModelSelectEvent } | null;
    }) {
        journal = snapshot.session;
        model = findModel(snapshot.model.provider, snapshot.model.id) ?? snapshot.model;
        thinkingLevel = snapshot.thinkingLevel;
        modelSettings = snapshot.settings;
        const notice = snapshot.notifications;
        if (notice) {
            for (const id of notice.callbacks) await native.callbacks.get(id)?.(notice.event);
        }
    }
    function mutateThinkingLevel(method: "session.setThinkingLevel" | "session.cycleThinkingLevel",
        level: ThinkingLevel | undefined, options?: { persist?: boolean }) {
        const result = write.then(async () => {
            const snapshot = await native.request(method, { level, persist: options?.persist, thinkingLevelMap: model?.thinkingLevelMap });
            if (!snapshot) return undefined;
            thinkingLevel = snapshot.thinkingLevel;
            modelSettings = snapshot.settings;
            journal = snapshot.session;
            return thinkingLevel;
        });
        write = result;
        void result.catch(() => {});
        return result;
    }
    const tools = new Map(options.tools?.map((tool) => [tool.name, tool]));
    const extensionTools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
    const builtins = new Map([...allToolNames].filter((name) => name !== "powershell")
        .map((name) => [name as string, createToolDefinition(name, tempDir)]));
    if (options.nativeCodemode) {
        builtins.set("codemode", { label: "codemode", ...await native.request("tools.declaration", "codemode"), execute: () => {
            throw new Error("The native codemode tool runs in the native process");
        } });
    }
    const excluded = createToolNameMatcher(options.excludedToolNames ?? []);
    const allowed = options.allowedToolNames && createToolNameMatcher(options.allowedToolNames);
    const allowlistFiltersMcp = options.allowedToolNames?.length === 0 ||
        options.allowedToolNames?.some((name) => name.startsWith("mcp__"));
    const enabled = (name: string) => !excluded(name) && (!allowed || allowed(name) ||
        (!allowlistFiltersMcp && isMcpToolName(name)));
    let activeToolNames = (options.initialActiveToolNames ?? options.settings?.defaultTools ??
        (options.tools ? options.tools.map((tool) => tool.name) : ["read", "bash", "edit", "write"])).filter(enabled);
    let systemPrompt = "";
    let runSystemPrompt: string | undefined;
    let bridgedTools = false;
    let nextCallback = 0;
    let extensionBindings: ExtensionBindings | undefined;
    let emitLifecycle: (event: SessionStartEvent | SessionShutdownEvent) => Promise<void> = async () => {};
    const toolRenderers: ToolRendererResolver[] = [];
    const pendingNamespaces = new Map<string, PendingNamespace>();
    const commands: { name: string; callback: number }[] = [];
    const mcpServers = new Map<string, RegisteredMcpServer>();
    const reportedMcpServers = new Set<string>();
    const noUi = createTestUiContext();
    let inputCallbacks: number[] = [];
    async function prepareInput(event: InputEvent, directQueue: boolean) {
        const handlers = inputCallbacks.slice();
        let step = await native.request("session.inputStep", { event, handlers, directQueue });
        while (step?.callback !== undefined) {
            const result = await native.callbacks.get(step.callback)?.(step.event);
            step = await native.request("session.inputStep", { event: step.event, handlers, next: step.next, result });
        }
        return step?.event as InputEvent | undefined;
    }
    let navigation: AbortController | undefined;
    let beforeTree: ((event: SessionBeforeTreeEvent) => Promise<SessionBeforeTreeResult | undefined>) | undefined;
    let afterTree: ((event: SessionTreeEvent) => Promise<void>) | undefined;
    let afterSettled: ((event: AgentSettledEvent) => Promise<void>) | undefined;
    let emitUserBash: (event: UserBashEvent) => Promise<UserBashEventResult | undefined> = async () => undefined;
    let hasLifecycleHandlers: (type: string) => boolean = () => false;
    let settledEvent: AgentSettledEvent | undefined;
    let runner = createRunner();
    function createRunner() {
        const current = {
            hasHandlers(type: string) {
                if (current !== runner) throw new Error("This extension runner is stale after reload.");
                return hasLifecycleHandlers(type);
            },
            emit(event: SessionStartEvent | SessionShutdownEvent) {
                if (current !== runner) throw new Error("This extension runner is stale after reload.");
                return emitLifecycle(event);
            },
            emitUserBash(event: UserBashEvent) {
                if (current !== runner) throw new Error("This extension runner is stale after reload.");
                return emitUserBash(event);
            },
            onError(listener: Parameters<typeof extensionErrorListeners.add>[0]) {
                extensionErrorListeners.add(listener);
                return () => extensionErrorListeners.delete(listener);
            },
            getActiveTools() {
                if (current !== runner) throw new Error("This extension runner is stale after reload.");
                return [...activeToolNames];
            },
            resolveToolRenderers(name: string, base: () => ToolRenderers | undefined) {
                const resolve = (index: number): ToolRenderers | undefined =>
                    index < toolRenderers.length ? toolRenderers[index](name, () => resolve(index + 1)) : base();
                return resolve(0);
            },
        };
        return current;
    }
    let missingToolCallback: number | undefined;
    let beforeToolCallback: number | undefined;
    let afterToolCallback: number | undefined;
    let toolHookIds = { beforeTool: [] as number[], afterTool: [] as number[] };
    let turnStartCallback: number | undefined;
    let turnEndCallback: number | undefined;
    let beforeSettleCallback: number | undefined;
    let agentStartCallback: number | undefined;
    let agentEndCallback: number | undefined;
    let contextCallbacks: { context: number[]; context_with_system: number[] } | undefined;
    let routeModelCallback: number | undefined;
    let prepareRequestCallback: number | undefined;
    let prepareRequest: Harness["session"]["agent"]["prepareRequest"];
    let collectingCustom: CustomMessageEntryDraft[] | undefined;
    let collectingHookQueue: Promise<void>[] | undefined;
    let handlingBeforeStart = false;
    let settledTriggers: CustomMessageEntryDraft[] | undefined;
    let declaredTools: ToolLoadout["declared"] = [];
    let hiddenDeclarations = new Set<string>();
    const getExposure = (name: string) => extensionTools.get(name)?.exposure ??
        (name === "codemode" && options.nativeCodemode ? "model-only" : "direct");
    const activatable = (name: string) => enabled(name) && getExposure(name) !== "hidden" &&
        (!allowed || allowed(name) || (getExposure(name) !== "direct" && extensionTools.has("tool_search")));
    const promptDefinition = (name: string) => extensionTools.get(name) ?? (options.tools ? undefined : builtins.get(name));
    function registeredTools() {
        const available = new Map<string, NonNullable<HarnessOptions["tools"]>[number] | Parameters<ExtensionAPI["registerTool"]>[0]>(
            options.tools ? tools : builtins,
        );
        for (const [name, tool] of extensionTools) available.set(name, tool);
        return [...available.values()].filter((tool) => enabled(tool.name));
    }
    function getToolLoadout(): ToolLoadout {
        const registered = registeredTools().map((tool) => {
            const definition = extensionTools.get(tool.name) ?? (!options.tools ? builtins.get(tool.name) : undefined);
            return definition ? wrapToolDefinition(definition) : tools.get(tool.name)!;
        });
        const active = new Set(activeToolNames);
        return {
            registered,
            declared: activeToolNames.flatMap((name) => registered.filter((tool) => tool.name === name)),
            callable: registered.filter(({ name }) => {
                const exposure = getExposure(name);
                return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(name));
            }),
            getExposure,
            getNamespace: (name) => extensionTools.get(name)?.namespace,
            getPromptGuidelines: (name) => promptDefinition(name)?.promptGuidelines ?? [],
        };
    }
    const extensionErrorListeners = new Set<(error: ExtensionError) => void>();
    const getAllTools = () => nativeMcpTools?.all ?? registeredTools().map((tool) => ({
        ...tool, exposure: getExposure(tool.name), namespace: extensionTools.get(tool.name)?.namespace,
        promptGuidelines: promptDefinition(tool.name)?.promptGuidelines,
    }));
    function reportExtensionError(event: string, cause: unknown, extensionPath = "<inline>") {
        const error = cause instanceof Error ? cause.message : String(cause);
        const detail = { event, error, extensionPath };
        extensionBindings?.onError?.(detail);
        for (const listener of extensionErrorListeners) listener(detail);
    }
    const buildPromptOptions = () => normalizeBuildSystemPromptOptions({
        cwd: tempDir,
        selectedTools: activeToolNames,
        hiddenTools: [...hiddenDeclarations],
        toolSnippets: Object.fromEntries([...builtins, ...extensionTools].flatMap(([name, tool]) =>
            tool.promptSnippet ? [[name, tool.promptSnippet]] : [])),
        toolGuidelines: Object.fromEntries([...(options.tools ? [] : builtins), ...extensionTools].flatMap(([name, tool]) =>
            tool.promptGuidelines ? [[name, tool.promptGuidelines]] : [])),
    });
    let basePromptOptions = buildPromptOptions();
    function applyToolLoadout(setup = false) {
        const loadout = getToolLoadout();
        activeToolNames = loadout.declared.map(({ name }) => name);
        hiddenDeclarations = new Set();
        const descriptions = new Map<string, string>();
        for (const { name } of loadout.declared) {
            try {
                const changes = extensionTools.get(name)?.prepareLoadout?.(loadout);
                for (const [name, description] of Object.entries(changes?.descriptions ?? {})) descriptions.set(name, description);
                for (const name of changes?.hiddenDeclarations ?? []) hiddenDeclarations.add(name);
            } catch (error) {
                reportExtensionError("prepare_loadout", error);
            }
        }
        declaredTools = loadout.declared.map((tool) => ({ ...tool, description: descriptions.get(tool.name) ?? tool.description }));
        const declarations = declaredTools.map((tool) => {
            const { name, description, parameters, executionMode, outputSchema } = tool;
            return { name, description, parameters, executionMode, outputSchema, builtin: !options.tools && !extensionTools.has(name) && builtins.has(name) };
        });
        basePromptOptions = buildPromptOptions();
        systemPrompt = buildSystemPrompt({ ...basePromptOptions, selectedTools: declarations.map(({ name }) => name) });
        const params = { tools: declarations, persistToolDeclarations: true, registry: options.nativeCodemode ? {
                tools: getAllTools().map((tool) => ({
                    name: tool.name, description: tool.description, parameters: tool.parameters, outputSchema: tool.outputSchema,
                    promptGuidelines: tool.promptGuidelines, exposure: tool.exposure, namespace: tool.namespace,
                    builtin: !options.tools && !extensionTools.has(tool.name),
                })),
                pending: [...pendingNamespaces.values()].map(({ namespace }) => namespace),
            } : undefined,
            modelTools: declarations.filter(({ name }) => !hiddenDeclarations.has(name)),
            systemPrompt, missingTool: missingToolCallback, ...toolHookIds,
            turnStart: turnStartCallback, turnEnd: turnEndCallback, beforeSettle: beforeSettleCallback,
            agentStart: agentStartCallback, agentEnd: agentEndCallback, context: contextCallbacks, routeModel: routeModelCallback, prepareRequest: prepareRequestCallback };
        write = write.then(async () => {
            const request = (params: object) =>
                setup ? native.setup("session.setToolLoadout", params) : native.request("session.setToolLoadout", params);
            const loadout = await request(params);
            if (!options.nativeCodemode) return;
            declaredTools = declaredTools.map((tool) => ({
                ...tool, description: loadout.tools.find(({ name }: { name: string }) => name === tool.name)?.description ?? tool.description,
            }));
            if (loadout.hidden.length === hiddenDeclarations.size) return;
            hiddenDeclarations = new Set(loadout.hidden);
            basePromptOptions = buildPromptOptions();
            systemPrompt = buildSystemPrompt({ ...basePromptOptions, selectedTools: declarations.map(({ name }) => name) });
            await request({ ...params, systemPrompt });
        });
        void write.catch(() => {});
    }
    function setActiveTools(names: string[]) {
        bridgedTools = true;
        const requested = new Set(names);
        activeToolNames = [...new Set([...activeToolNames.filter((name) => requested.has(name)), ...names])].filter((name) => activatable(name) &&
            (extensionTools.has(name) || tools.has(name) || (!options.tools && builtins.has(name))));
        applyToolLoadout();
        return write;
    }
    const nested = new NestedToolCallRunner({
        getTools: () => getToolLoadout().callable,
        isSequential: () => false,
        async runToolCall(toolCall, parentToolCallId, signal, onUpdate) {
            const assistantMessage = messages.findLast((message) => message.role === "assistant");
            if (!assistantMessage) {
                return { toolCall, result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} }, isError: true };
            }
            const callable = getToolLoadout().callable.map((tool) => ({
                ...tool,
                execute: (id: string, args: unknown, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback) =>
                    !options.tools && !extensionTools.has(tool.name)
                        ? native.request("tool.run", { name: tool.name, arguments: args })
                        : invokeTool({ type: "toolCall", name: tool.name, id, arguments: args as AgentToolCall["arguments"] }, signal, onUpdate, true),
            }));
            return runToolCall(toolCall, {
                tools: callable, assistantMessage, context: { messages, tools: declaredTools }, signal, onUpdate,
                beforeToolCall: async ({ args }) => {
                    if (beforeToolCallback === undefined) return;
                    const result = await native.callbacks.get(beforeToolCallback)?.({
                        type: "tool_call", toolName: toolCall.name, toolCallId: toolCall.id, parentToolCallId, input: args,
                    });
                    if (result?.error) throw new Error(result.error);
                    return result;
                },
                afterToolCall: async ({ args, result, isError }) => {
                    if (afterToolCallback === undefined) return;
                    return native.callbacks.get(afterToolCallback)?.({
                        type: "tool_result", toolName: toolCall.name, toolCallId: toolCall.id, parentToolCallId, input: args, result, isError,
                    });
                },
            });
        },
        async emit(event) {
            events.push(event);
            for (const listener of listeners) listener(event);
        },
    });
    const fixtureModelRegistry = { find: findModel };
    function invokeTool(call: AgentToolCall, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback, validated = false) {
        const extension = extensionTools.get(call.name);
        if (extension) {
            if (!validated && extension.prepareArguments) throw new Error("Unsupported native simulation: prepareArguments");
            const context = new Proxy({
                cwd: tempDir, model, thinkingLevel, signal,
                get hasUI() { return extensionBindings?.uiContext !== undefined; },
                get ui() { return extensionBindings?.uiContext ?? noUi; },
                isProjectTrusted: () => projectTrusted,
                getSystemPrompt: () => runSystemPrompt ?? systemPrompt,
                get tools() { return getToolLoadout().callable; },
                get sessionManager() { return supported.sessionManager; },
                modelRegistry: fixtureModelRegistry,
                executeTool: (name: string, args: unknown, options?: Parameters<ExtensionToolContext["executeTool"]>[2]) =>
                    nested.execute(call.id, name, args, { ...options, signal: options?.signal ?? signal }),
            }, {
                get(target, key) {
                    if (key in target) return Reflect.get(target, key);
                    throw new Error(`Unsupported native simulation: extension tool context ${String(key)}`);
                },
            }) as unknown as ExtensionToolContext;
            return extension.execute(call.id, call.arguments, signal, onUpdate, context);
        }
        const tool = tools.get(call.name);
        if (!tool || (!validated && (options.excludedToolNames?.includes(call.name) ||
            (options.allowedToolNames && !options.allowedToolNames.includes(call.name)) ||
            (!bridgedTools && options.initialActiveToolNames && !options.initialActiveToolNames.includes(call.name))))) {
            throw new Error(`Tool ${call.name} not found`);
        }
        if (!validated && tool.prepareArguments) throw new Error("Unsupported native simulation: prepareArguments");
        return tool.execute(call.id, call.arguments, signal, onUpdate);
    }
    native.onTool = async (call: AgentToolCall, signal: AbortSignal, onUpdate: AgentToolUpdateCallback) => {
        try {
            const result = await invokeTool(call, signal, onUpdate);
            const nestedResult = nested.takeRecord(call.id);
            if (!nestedResult) return result;
            const usage = result.usage && nestedResult.usage ? combineUsage(result.usage, nestedResult.usage) :
                result.usage ?? nestedResult.usage;
            return { ...result, nestedCalls: nestedResult.calls, usage };
        } finally {
            nested.takeRecord(call.id);
        }
    };
    const events: Harness["events"] = [];
    const listeners = new Set<(event: Harness["events"][number]) => void>();
    let messages: Harness["session"]["messages"] = journal.messages;
    function setSessionName(name: string) {
        const result = write.then(async () => {
            journal = await native.request("session.setSessionName", { entryId: randomUUID(), name });
        });
        write = result;
        void result.catch(() => {});
        return result;
    }
    function queueAgentMessage(queue: "steer" | "followUp", message: Harness["session"]["messages"][number]) {
        const params = { queue, message: structuredClone(message) };
        write = write.then(async () => { pendingMessageCount = await native.request("session.queueAgentMessage", params); });
        void write.catch(() => {});
    }
    const agent = {
        streamFunction: undefined as Harness["session"]["agent"]["streamFunction"] | undefined,
        get prepareRequest() { return prepareRequest; },
        set prepareRequest(next: Harness["session"]["agent"]["prepareRequest"]) {
            prepareRequest = next;
            const callback = prepareRequestCallback ??= ++nextCallback;
            native.callbacks.set(callback, async () => {
                try {
                    const update = await prepareRequest?.({ context: { messages, tools: declaredTools }, model: model!, thinkingLevel }, promptSignal?.signal);
                    if (update) throw new Error("Unsupported native simulation: replaced request");
                    return {};
                } catch (error) {
                    return { error: error instanceof Error ? error.message : String(error) };
                }
            });
            applyToolLoadout();
        },
        hasQueuedMessages: () => pendingMessageCount > 0,
        steer: (message: Harness["session"]["messages"][number]) => queueAgentMessage("steer", message),
        followUp: (message: Harness["session"]["messages"][number]) => queueAgentMessage("followUp", message),
        subscribe(listener: (event: Harness["events"][number]) => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        async waitForIdle() {
            while (pendingPrompts.size) await Promise.allSettled([...pendingPrompts]);
        },
        state: {
            get tools() { return nativeMcpTools?.modelTools ?? (declaredTools.length || bridgedTools ? declaredTools : getToolLoadout().declared); },
            get model() { return model; },
            set model(next: Model | undefined) {
                model = next;
                const reference = next ? { provider: next.provider, id: next.id } : null;
                write = write.then(() => native.request("session.setAgentModel", reference));
                void write.catch(() => {});
            },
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
    const pendingPrompts = new Set<Promise<unknown>>();
    const bashSignals = new Map<number, AbortController>();
    const bashStreams = new Map<number, (delta: string) => void>();
    let hasPendingBashMessages = false;
    let promptSignal: AbortController | undefined;
    let isCompacting = false;
    let compactionSignal: AbortController | undefined;
    let compactionRun: Promise<unknown> | undefined;
    let standaloneCompaction: AbortController | undefined;
    let isRetrying = false;
    let retryAttempt = 0;
    let steering: readonly string[] = [];
    let followUp: readonly string[] = [];
    let pendingMessageCount = 0;
    let runSettled: Promise<void> | undefined;
    let onStarted: (() => void) | undefined;
    const faux = { state: { callCount: 0 } };
    let onSessionName: (event: { type: "session_info_changed"; name: string | undefined }) => void = () => {};
    native.onEvent = (event: Harness["events"][number] | { type: "bash_output"; streamToken: number; delta: string } |
        { type: "journal_delta"; delta: { entries: SessionEntry[]; leafId: string | null } } |
        { type: "session_info_changed"; name: string | null; session: typeof journal } |
        { type: "message_start" | "message_end"; message: Harness["session"]["messages"][number]; session: typeof journal } |
        { type: "extension_error"; event: string; error: string } |
        { type: "mcp_startup_notice"; message: string }) => {
        if (event.type === "mcp_startup_notice") {
            extensionBindings?.uiContext?.notify(event.message, "info");
            return;
        }
        if (event.type === "extension_error") {
            reportExtensionError(event.event, event.error);
            return;
        }
        if (event.type === "bash_output") {
            bashStreams.get(event.streamToken)?.(event.delta);
            return;
        }
        if (event.type === "journal_delta") {
            journal = { ...journal, entries: [...journal.entries, ...event.delta.entries], leafId: event.delta.leafId };
            return;
        }
        if (event.type === "entry_appended" && "session" in event) {
            journal = event.session;
            messages = journal.messages;
            event = { type: event.type, entry: event.entry };
        }
        if (event.type === "session_info_changed" && "session" in event) {
            journal = event.session;
            event = { type: event.type, name: event.name ?? undefined };
            events.push(event);
            for (const listener of listeners) listener(event);
            onSessionName(event);
            return;
        }
        if (event.type === "agent_start") {
            isStreaming = true;
            promptSignal = new AbortController();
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
        if (event.type === "agent_settled") {
            settledEvent = event;
            isStreaming = false;
            promptSignal = undefined;
            runSystemPrompt = undefined;
        }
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
            pendingMessageCount = event.pendingMessageCount;
        }
        if ((event.type === "message_start" || event.type === "message_end") && "session" in event) {
            journal = event.session;
            messages = journal.messages;
            event = { type: event.type, message: event.message };
        } else if (event.type === "message_end") messages = [...messages, event.message];
        events.push(event);
        for (const listener of listeners) listener(event);
    };
    async function installExtensions(reloading = false) {
        if (!options.extensionFactories) return;
        type Handler<Event, Result> = (event: Event, context: unknown) => Result | undefined | Promise<Result | undefined>;
        type CompactHandler = Handler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
        type MessageHandler = Handler<MessageEndEvent, MessageEndEventResult>;
        type StartHandler = Handler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
        type ToolCallHandler = Handler<ToolCallEvent, ToolCallEventResult>;
        type ToolResultHandler = Handler<ToolResultEvent, ToolResultEventResult>;
        const handlers = new Set<CompactHandler>();
        const compactedHandlers = new Set<Handler<SessionCompactEvent, void>>();
        const compactFailedHandlers = new Set<Handler<SessionCompactFailedEvent, void>>();
        const messageHandlers = new Set<MessageHandler>();
        const messageStarts = new Set<Handler<MessageStartEvent, void>>();
        const startHandlers = new Set<StartHandler>();
        const toolCalls = new Set<ToolCallHandler>();
        const toolResults = new Set<ToolResultHandler>();
        const turnStarts = new Set<Handler<TurnStartEvent, void>>();
        const turnEnds = new Set<Handler<TurnEndEvent, TurnEndEventResult>>();
        const settleBoundaries = new Set<Handler<AgentBeforeSettleEvent, TurnEndEventResult>>();
        const agentStarts = new Set<Handler<AgentStartEvent, void>>();
        const agentEnds = new Set<Handler<AgentEndEvent, void>>();
        const contexts = { context: [] as number[], context_with_system: [] as number[] };
        const mcpChanges = new Set<Handler<McpServersChangeEvent, void>>();
        inputCallbacks = [];
        const treePreflights = new Set<Handler<SessionBeforeTreeEvent, SessionBeforeTreeResult>>();
        const treeHandlers = new Set<Handler<SessionTreeEvent, void>>();
        const settledHandlers = new Set<Handler<AgentSettledEvent, void>>();
        const sessionStarts = new Set<Handler<SessionStartEvent, void>>();
        const sessionShutdowns = new Set<Handler<SessionShutdownEvent, void>>();
        const nameHandlers = new Set<Handler<{ type: "session_info_changed"; name: string | undefined }, void>>();
        onSessionName = (event) => { void emit(nameHandlers, event); };
        const modelSelectHooks = new Set<number>();
        const syncModelSelectHooks = () => {
            const callbacks = [...modelSelectHooks];
            write = write.then(() => native.request("extension.setModelSelectHooks", callbacks));
            void write.catch(() => {});
        };
        const userBashHandlers = new Set<{ path: string; handler: Handler<UserBashEvent, UserBashEventResult> }>();
        hasLifecycleHandlers = (type) => type === "session_start" ? sessionStarts.size !== 0 :
            type === "session_shutdown" ? sessionShutdowns.size !== 0 : false;
        const hookContext = new Proxy({
            cwd: tempDir,
            get model() { return model; },
            get hasUI() { return extensionBindings?.uiContext !== undefined; },
            get ui() { return extensionBindings?.uiContext ?? noUi; },
            get mode() { return extensionBindings?.mode ?? "print"; },
            get modelRegistry() { return fixtureModelRegistry; },
            get sessionManager() { return supported.sessionManager; },
            isProjectTrusted: () => projectTrusted,
            isIdle: () => !isStreaming && !isCompacting && !navigation,
            getSystemPrompt: () => runSystemPrompt ?? systemPrompt,
            get signal() { return promptSignal?.signal; },
            abort() {
                void native.request("session.abort").catch(() => {});
                promptSignal?.abort();
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: extension context ${String(key)}`);
            },
        });
        const fixtureModelRegistry = new Proxy({
            find: findModel,
            stream: modelRuntime.streamSimple,
            streamSimple: modelRuntime.streamSimple,
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: extension model registry ${String(key)}`);
            },
        });
        emitUserBash = async (event) => {
            for (const { path, handler } of [...userBashHandlers]) {
                try {
                    const value = await handler(event, hookContext);
                    if (value === undefined) continue;
                    if (value && typeof value === "object") {
                        const { result, operations } = value;
                        if (result === undefined && operations && typeof operations === "object" && typeof operations.exec === "function") return value;
                        if (operations === undefined && result && typeof result === "object" &&
                            typeof result.output === "string" && "exitCode" in result &&
                            (result.exitCode === undefined || typeof result.exitCode === "number") &&
                            typeof result.cancelled === "boolean" && typeof result.truncated === "boolean" &&
                            (result.fullOutputPath === undefined || typeof result.fullOutputPath === "string") &&
                            (result.fullOutputError === undefined || typeof result.fullOutputError === "string")) return value;
                    }
                    throw new Error("Invalid user_bash handler result: return undefined for local execution or exactly one valid { operations } or { result } object");
                } catch (error) {
                    reportExtensionError("user_bash", error, path);
                    throw error;
                }
            }
        };
        function notifyMcpServers() {
            if (!extensionBindings) return;
            if (mcpChanges.size === 0) {
                for (const server of mcpServers.values()) {
                    if (reportedMcpServers.has(server.name)) continue;
                    reportedMcpServers.add(server.name);
                    reportExtensionError("register_mcp_server",
                        `MCP server "${server.name}" is registered, but no loaded extension connects MCP servers; another extension may have replaced the built-in MCP support`,
                        server.extensionPath);
                }
                return;
            }
            const event: McpServersChangeEvent = { type: "mcp_servers_change", servers: [...mcpServers.values()] };
            for (const handler of [...mcpChanges]) {
                void Promise.resolve().then(() => handler(event, hookContext))
                    .catch((error) => reportExtensionError(event.type, error));
            }
        }
        let extensionsInstalled = false;
        emitLifecycle = async (event) => {
            if (event.type === "session_start") {
                for (const handler of [...sessionStarts]) await handler(event, hookContext);
                if (mcpChanges.size === 0) notifyMcpServers();
            } else {
                for (const handler of [...sessionShutdowns]) await handler(event, hookContext);
            }
        };
        const fixtureAPI = new Proxy({
            setSessionName,
            getSessionName,
            registerProvider: modelRuntime.registerProvider,
            unregisterProvider: modelRuntime.unregisterProvider,
            registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
                bridgedTools = true;
                const previous = extensionTools.get(tool.name);
                extensionTools.set(tool.name, tool);
                const exposure = getExposure(tool.name);
                activeToolNames = activeToolNames.filter(activatable);
                const declarable = exposure === "direct" || exposure === "model-only";
                const wasDeclarable = previous && (previous.exposure === undefined ||
                    previous.exposure === "direct" || previous.exposure === "model-only");
                if (activatable(tool.name) && declarable && (allowed ? allowed(tool.name) :
                    tool.defaultActive !== false && (!wasDeclarable || previous.defaultActive === false)) &&
                    !activeToolNames.includes(tool.name)) activeToolNames.push(tool.name);
                if (extensionsInstalled) applyToolLoadout();
            },
            setActiveTools,
            getActiveTools: () => [...activeToolNames],
            getAllTools,
            getSettings: () => structuredClone(modelSettings),
            registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) {
                if (!name || typeof command?.handler !== "function") throw new Error("Invalid extension command");
                const callback = ++nextCallback;
                commands.push({ name, callback });
                native.callbacks.set(callback, async (args: string) => {
                    try {
                        const context = new Proxy(hookContext, {
                            get(target, key) {
                                if (key === "getSystemPromptOptions") return () => basePromptOptions;
                                if (key === "waitForIdle") return extensionBindings?.commandContextActions?.waitForIdle ??
                                    (() => native.request("session.waitForIdle"));
                                if (key === "reload") return extensionBindings?.commandContextActions?.reload ??
                                    (() => session.reload());
                                return Reflect.get(target, key);
                            },
                        });
                        await command.handler(args, context as unknown as ExtensionCommandContext);
                    } catch (error) {
                        reportExtensionError("command", error, `command:${name}`);
                    }
                });
            },
            appendUsage(record: Parameters<ExtensionAPI["appendUsage"]>[0]) {
                const fields = structuredClone(record);
                appendEntry("session.appendUsage", (base) => ({ ...base, ...fields, type: "usage" }), fields);
            },
            getMcpServers: () => [...mcpServers.values()],
            sendUserMessage(content: Parameters<ExtensionAPI["sendUserMessage"]>[0], options?: Parameters<ExtensionAPI["sendUserMessage"]>[1]) {
                const delivery = session.sendUserMessage(content, options).catch((error) => reportExtensionError("sendUserMessage", error));
                if (options?.deliverAs) collectingHookQueue?.push(delivery);
            },
            sendMessage(message: Parameters<ExtensionAPI["sendMessage"]>[0], options?: Parameters<ExtensionAPI["sendMessage"]>[1]) {
                const draft: CustomMessageEntryDraft = { ...message, type: "custom_message" };
                if (!handlingBeforeStart && !options?.triggerTurn && !options?.deliverAs && collectingCustom) {
                    collectingCustom.push(draft);
                } else if (options?.triggerTurn && settledTriggers) {
                    settledTriggers.push(draft);
                } else if (options?.triggerTurn && !isStreaming) {
                    void prompt("", undefined, false, draft).catch((error) => reportExtensionError("sendMessage", error));
                } else {
                    void sendCustomMessage(message, options).catch((error) => reportExtensionError("sendMessage", error));
                }
            },
            registerVirtualModel(definition: Parameters<ExtensionAPI["registerVirtualModel"]>[0]) {
                const { route, ...fields } = definition;
                virtualModels.set(`${fields.provider}/${fields.id}`, route);
                write = write.then(async () => {
                    await native.request("models.registerVirtual", fields);
                    catalog = await native.request("models.snapshot");
                });
                void write.catch(() => {});
            },
            registerToolRenderer(resolver: ToolRendererResolver) {
                toolRenderers.push(resolver);
            },
            registerPendingNamespace(namespace: PendingNamespace["namespace"], ready: Promise<unknown>) {
                const entry = { namespace, ready: ready.then(() => undefined) };
                pendingNamespaces.set(namespace.name, entry);
                const finish = () => {
                    if (pendingNamespaces.get(namespace.name) === entry) pendingNamespaces.delete(namespace.name);
                    if (options.nativeCodemode && extensionsInstalled) applyToolLoadout();
                };
                void entry.ready.then(finish, finish);
            },
            getPendingNamespaces: () => [...pendingNamespaces.values()],
            on(event: string, handler: CompactHandler | MessageHandler | StartHandler | ToolCallHandler | ToolResultHandler | Handler<SessionStartEvent, void> | Handler<SessionShutdownEvent, void> | Handler<TurnStartEvent, void> | Handler<McpServersChangeEvent, void> | Handler<InputEvent, InputEventResult> | Handler<SessionBeforeTreeEvent, SessionBeforeTreeResult> | Handler<SessionTreeEvent, void> | Handler<AgentSettledEvent, void> | Handler<ModelSelectEvent, void> | Handler<SessionCompactEvent, void> | Handler<SessionCompactFailedEvent, void> | Handler<MessageStartEvent, void>) {
                if (event === "model_select") {
                    const id = ++nextCallback;
                    const callback = handler as Handler<ModelSelectEvent, void>;
                    native.callbacks.set(id, async (notice: ModelSelectEvent) => {
                        try { await callback(notice, hookContext); }
                        catch (error) { reportExtensionError(notice.type, error); }
                    });
                    modelSelectHooks.add(id);
                    if (extensionsInstalled) syncModelSelectHooks();
                    return () => {
                        modelSelectHooks.delete(id);
                        if (extensionsInstalled) syncModelSelectHooks();
                    };
                }
                if (event === "session_start") {
                    const registered = handler as Handler<SessionStartEvent, void>;
                    sessionStarts.add(registered);
                    return () => { sessionStarts.delete(registered); };
                }
                if (event === "session_shutdown") {
                    const registered = handler as Handler<SessionShutdownEvent, void>;
                    sessionShutdowns.add(registered);
                    return () => { sessionShutdowns.delete(registered); };
                }
                if (event === "session_before_compact") {
                    handlers.add(handler as CompactHandler);
                    return () => { handlers.delete(handler as CompactHandler); };
                }
                if (event === "session_compact") {
                    const registered = handler as Handler<SessionCompactEvent, void>;
                    compactedHandlers.add(registered);
                    return () => { compactedHandlers.delete(registered); };
                }
                if (event === "session_compact_failed") {
                    const registered = handler as Handler<SessionCompactFailedEvent, void>;
                    compactFailedHandlers.add(registered);
                    return () => { compactFailedHandlers.delete(registered); };
                }
                if (event === "message_start") {
                    const registered = handler as Handler<MessageStartEvent, void>;
                    messageStarts.add(registered);
                    return () => { messageStarts.delete(registered); };
                }
                if (event === "message_end") {
                    messageHandlers.add(handler as MessageHandler);
                    return () => { messageHandlers.delete(handler as MessageHandler); };
                }
                if (event === "session_info_changed") {
                    const registered = handler as Handler<{ type: "session_info_changed"; name: string | undefined }, void>;
                    nameHandlers.add(registered);
                    return () => { nameHandlers.delete(registered); };
                }
                if (event === "before_agent_start") {
                    startHandlers.add(handler as StartHandler);
                    return () => { startHandlers.delete(handler as StartHandler); };
                }
                if (event === "tool_call") {
                    toolCalls.add(handler as ToolCallHandler);
                    return () => { toolCalls.delete(handler as ToolCallHandler); };
                }
                if (event === "tool_result") {
                    toolResults.add(handler as ToolResultHandler);
                    return () => { toolResults.delete(handler as ToolResultHandler); };
                }
                if (event === "turn_start") {
                    const registered = handler as Handler<TurnStartEvent, void>;
                    turnStarts.add(registered);
                    return () => { turnStarts.delete(registered); };
                }
                if (event === "turn_end") {
                    const registered = handler as Handler<TurnEndEvent, TurnEndEventResult>;
                    turnEnds.add(registered);
                    return () => { turnEnds.delete(registered); };
                }
                if (event === "agent_before_settle") {
                    const registered = handler as Handler<AgentBeforeSettleEvent, TurnEndEventResult>;
                    settleBoundaries.add(registered);
                    return () => { settleBoundaries.delete(registered); };
                }
                if (event === "agent_start") {
                    const registered = handler as Handler<AgentStartEvent, void>;
                    agentStarts.add(registered);
                    return () => { agentStarts.delete(registered); };
                }
                if (event === "agent_end") {
                    const registered = handler as Handler<AgentEndEvent, void>;
                    agentEnds.add(registered);
                    return () => { agentEnds.delete(registered); };
                }
                if (event === "context" || event === "context_with_system") {
                    const registered = handler as Handler<ContextEvent | ContextWithSystemEvent, ContextEventResult>;
                    const id = ++nextCallback;
                    contexts[event].push(id);
                    native.callbacks.set(id, async (input: ContextEvent | ContextWithSystemEvent) => {
                        const original = [...input.messages];
                        try {
                            const result = await registered(input, hookContext);
                            const messages = result?.messages ?? input.messages;
                            return { messages, sameReferences: original.length === messages.length &&
                                original.every((message, index) => message === messages[index]) };
                        } catch (error) {
                            reportExtensionError(event, error);
                            return null;
                        }
                    });
                    return () => { contexts[event] = contexts[event].filter((callback) => callback !== id); };
                }
                if (event === "mcp_servers_change") {
                    const registered = handler as Handler<McpServersChangeEvent, void>;
                    mcpChanges.add(registered);
                    return () => { mcpChanges.delete(registered); };
                }
                if (event === "input") {
                    const registered = handler as Handler<InputEvent, InputEventResult>;
                    const id = ++nextCallback;
                    inputCallbacks.push(id);
                    native.callbacks.set(id, async (event: InputEvent) => {
                        try {
                            return await registered(event, hookContext);
                        } catch (error) {
                            reportExtensionError(event.type, error);
                        }
                    });
                    return () => { inputCallbacks = inputCallbacks.filter((callback) => callback !== id); };
                }
                if (event === "session_before_tree") {
                    const registered = handler as Handler<SessionBeforeTreeEvent, SessionBeforeTreeResult>;
                    treePreflights.add(registered);
                    return () => { treePreflights.delete(registered); };
                }
                if (event === "session_tree") {
                    const registered = handler as Handler<SessionTreeEvent, void>;
                    treeHandlers.add(registered);
                    return () => { treeHandlers.delete(registered); };
                }
                if (event === "agent_settled") {
                    const registered = handler as Handler<AgentSettledEvent, void>;
                    settledHandlers.add(registered);
                    return () => { settledHandlers.delete(registered); };
                }
                throw new Error(`Unsupported native simulation: extension hook ${event}`);
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: extension API ${String(key)}`);
            },
        }) as unknown as ExtensionAPI;
        const toolOwners = new Map<string, string>();
        for (const [index, input] of options.extensionFactories.entries()) {
            const extensionPath = typeof input === "function" ? `<inline:${index + 1}>`
                : "name" in input ? `<inline:${input.name}>` : input.path ?? `<inline:${index + 1}>`;
            const api = new Proxy(fixtureAPI, {
                get(target, key) {
                    if (key === "on") return (event: string, handler: Parameters<typeof target.on>[1]) => {
                        if (event !== "user_bash") return target.on(event, handler);
                        const registration = { path: extensionPath, handler: handler as Handler<UserBashEvent, UserBashEventResult> };
                        userBashHandlers.add(registration);
                        return () => { userBashHandlers.delete(registration); };
                    };
                    if (key === "registerTool") return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
                        const owner = toolOwners.get(tool.name);
                        if (owner !== undefined && owner !== extensionPath) return;
                        toolOwners.set(tool.name, extensionPath);
                        target.registerTool(tool);
                    };
                    if (key === "registerMcpServer") return (name: string, config: RegisteredMcpServer["config"]) => {
                        const validated = validateMcpServerConfig(name, config);
                        if (typeof validated === "string") throw new Error(`Invalid MCP server registered by extension "${extensionPath}": ${validated}`);
                        const owner = mcpServers.get(name)?.extensionPath;
                        if (owner !== undefined && owner !== extensionPath) throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
                        for (const server of mcpServers.values()) {
                            if (server.name !== name && mcpNamespace(server.name) === mcpNamespace(name)) {
                                throw new Error(`MCP server "${name}" conflicts with registered server "${server.name}"`);
                            }
                        }
                        mcpServers.set(name, { name, config: structuredClone(validated), extensionPath });
                        if (extensionsInstalled) notifyMcpServers();
                    };
                    if (key === "unregisterMcpServer") return (name: string) => {
                        if (mcpServers.get(name)?.extensionPath !== extensionPath) return;
                        mcpServers.delete(name);
                        if (extensionsInstalled) notifyMcpServers();
                    };
                    return Reflect.get(target, key);
                },
            });
            await (typeof input === "function" ? input : input.factory)(api);
        }
        extensionsInstalled = true;
        if (modelSelectHooks.size || reloading) syncModelSelectHooks();
        async function emit<Event extends { type: string }>(handlers: Set<Handler<Event, void>>, event: Event) {
            for (const handler of [...handlers]) {
                try { await handler(event, hookContext); }
                catch (error) { reportExtensionError(event.type, error); }
            }
        }
        beforeTree = async (event) => {
            let result: SessionBeforeTreeResult | undefined;
            for (const handler of [...treePreflights]) {
                try {
                    const update = await handler(event, hookContext);
                    if (update?.cancel) return update;
                    if (update) result = { ...result, ...update };
                } catch (error) {
                    reportExtensionError(event.type, error);
                }
            }
            return result;
        };
        afterTree = (event) => emit(treeHandlers, event);
        afterSettled = (event) => emit(settledHandlers, event);
        if (options.allowedToolNames) {
            for (const { name } of registeredTools()) {
                const exposure = getExposure(name);
                if ((exposure === "direct" || exposure === "model-only") && !activeToolNames.includes(name)) activeToolNames.push(name);
            }
        }
        missingToolCallback = undefined;
        if ([...extensionTools.values()].some((tool) => tool.directCallError)) {
            missingToolCallback = ++nextCallback;
            native.callbacks.set(missingToolCallback, (missing: string) => {
                const loadout = getToolLoadout();
                for (const { name } of loadout.declared) {
                    try {
                        const error = extensionTools.get(name)?.directCallError?.(missing, loadout);
                        if (error !== undefined) return error;
                    } catch (error) {
                        reportExtensionError("direct_call_error", error);
                    }
                }
                return null;
            });
        }
        const hadLoadoutHooks = beforeToolCallback !== undefined || afterToolCallback !== undefined ||
            turnStartCallback !== undefined || turnEndCallback !== undefined || beforeSettleCallback !== undefined ||
            agentStartCallback !== undefined || agentEndCallback !== undefined || contextCallbacks !== undefined || routeModelCallback !== undefined;
        routeModelCallback = virtualModels.size ? ++nextCallback : undefined;
        if (routeModelCallback !== undefined) native.callbacks.set(routeModelCallback, async (request: ModelRouteRequest) => {
            const { model: virtual, state } = request;
            const route = virtualModels.get(`${virtual.provider}/${virtual.id}`);
            try {
                if (!route) throw new Error("Virtual model router unavailable");
                const result = await route({ ...request, signal: promptSignal?.signal }, hookContext);
                return { model: { provider: result.model.provider, id: result.model.id }, thinkingLevel: result.thinkingLevel,
                    state: result.state !== state ? result.state : undefined };
            } catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            }
        });
        contextCallbacks = contexts.context.length || contexts.context_with_system.length ? contexts : undefined;
        function registerBoundary<Event extends TurnEndEvent | AgentBeforeSettleEvent>(
            type: Event["type"], handlers: Set<Handler<Event, TurnEndEventResult>>,
        ) {
            if (!handlers.size) return undefined;
            const callback = ++nextCallback;
            native.callbacks.set(callback, async ({ session: snapshot, pendingMessages: _pendingMessages, ...base }) => {
                if (base.invalidContinuation) {
                    reportExtensionError(type, new Error(`${type} requested continuation without runnable model context`));
                    return null;
                }
                journal = snapshot;
                messages = snapshot.messages;
                let entries: SessionBoundaryDraft[] = [];
                let shouldContinue = false;
                const pendingCustom: CustomMessageEntryDraft[] = [];
                const queued: Promise<void>[] = [];
                collectingCustom = pendingCustom;
                collectingHookQueue = queued;
                try {
                for (const handler of [...handlers]) {
                    try {
                        const context = await native.request("session.previewBoundary", entries);
                        const result = await handler({ ...base, entries, continue: shouldContinue, context } as Event, hookContext);
                        entries = result?.entries ?? entries;
                        shouldContinue = result?.continue ?? shouldContinue;
                    } catch (error) {
                        reportExtensionError(type, error);
                    }
                }
                } finally {
                    collectingCustom = undefined;
                    collectingHookQueue = undefined;
                }
                await Promise.all(queued);
                return { entries, continue: shouldContinue, pendingCustom };
            });
            return callback;
        }
        turnEndCallback = registerBoundary("turn_end", turnEnds);
        beforeSettleCallback = registerBoundary("agent_before_settle", settleBoundaries);
        agentStartCallback = agentStarts.size ? ++nextCallback : undefined;
        if (agentStartCallback !== undefined) native.callbacks.set(agentStartCallback, async (event: AgentStartEvent) => {
            await emit(agentStarts, event);
            return null;
        });
        agentEndCallback = agentEnds.size ? ++nextCallback : undefined;
        if (agentEndCallback !== undefined) native.callbacks.set(agentEndCallback, async (event: AgentEndEvent) => {
            const pendingCustom: CustomMessageEntryDraft[] = [];
            const queued: Promise<void>[] = [];
            collectingCustom = pendingCustom;
            collectingHookQueue = queued;
            try { await emit(agentEnds, event); }
            finally {
                collectingCustom = undefined;
                collectingHookQueue = undefined;
            }
            await Promise.all(queued);
            return { pendingCustom };
        });
        turnStartCallback = turnStarts.size > 0 ? ++nextCallback : undefined;
        if (turnStartCallback !== undefined) {
            native.callbacks.set(turnStartCallback, async (event: TurnStartEvent) => {
                for (const handler of [...turnStarts]) {
                    try {
                        await handler(event, hookContext);
                    } catch (error) {
                        reportExtensionError(event.type, error);
                    }
                }
                return null;
            });
        }
        const beforeTool = async (handler: ToolCallHandler, event: ToolCallEvent) => {
            try {
                const result = await handler(event, hookContext);
                return { ...result, input: event.input };
            } catch (error) {
                return { error: error instanceof Error ? error.message : `Extension failed, blocking execution: ${String(error)}` };
            }
        };
        const afterTool = async (handler: ToolResultHandler, { result, ...metadata }:
            Pick<ToolResultEvent, "type" | "input" | "toolCallId" | "toolName" | "isError"> & { result: ToolResultEventResult }) => {
            try {
                return await handler({ ...result, ...metadata, content: result.content ?? [] } as ToolResultEvent, hookContext) ?? null;
            } catch (error) {
                reportExtensionError("tool_result", error);
                return null;
            }
        };
        toolHookIds = {
            beforeTool: [...toolCalls].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, (event: ToolCallEvent) => beforeTool(handler, event));
                return id;
            }),
            afterTool: [...toolResults].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, (event: Parameters<typeof afterTool>[1]) => afterTool(handler, event));
                return id;
            }),
        };
        beforeToolCallback = toolCalls.size > 0 ? ++nextCallback : undefined;
        if (beforeToolCallback !== undefined) {
            native.callbacks.set(beforeToolCallback, async (event: ToolCallEvent) => {
                try {
                    for (const handler of [...toolCalls]) {
                        const result = await handler(event, hookContext);
                        if (result?.block) return { ...result, input: event.input };
                    }
                    return { input: event.input };
                } catch (error) {
                    return { error: error instanceof Error ? error.message : `Extension failed, blocking execution: ${String(error)}` };
                }
            });
        }
        afterToolCallback = toolResults.size > 0 ? ++nextCallback : undefined;
        if (afterToolCallback !== undefined) {
            native.callbacks.set(afterToolCallback, async ({ result, ...metadata }: Pick<ToolResultEvent, "type" | "input" | "toolCallId" | "toolName" | "isError"> & { result: ToolResultEventResult }) => {
                const event = { ...result, ...metadata, content: result.content ?? [] } as ToolResultEvent;
                const changes: ToolResultEventResult = {};
                for (const handler of [...toolResults]) {
                    try {
                        const change = await handler(event, hookContext);
                        if (!change) continue;
                        if (change.content !== undefined && change.structuredContent === undefined) {
                            delete event.structuredContent;
                            delete changes.structuredContent;
                        }
                        for (const key of ["content", "details", "structuredContent", "isError", "usage"] as const) {
                            if (change[key] !== undefined) {
                                Object.assign(event, { [key]: change[key] });
                                Object.assign(changes, { [key]: change[key] });
                            }
                        }
                    } catch (error) {
                        reportExtensionError("tool_result", error);
                    }
                }
                return changes;
            });
        }
        if (extensionTools.size > 0 || beforeToolCallback !== undefined || afterToolCallback !== undefined ||
            turnStartCallback !== undefined || turnEndCallback !== undefined || beforeSettleCallback !== undefined ||
            agentStartCallback !== undefined || agentEndCallback !== undefined || contextCallbacks !== undefined ||
            routeModelCallback !== undefined || hadLoadoutHooks) {
            bridgedTools = true;
            applyToolLoadout();
        }
        const compactionHooks: Record<string, number[]> = {};
        if (handlers.size > 0) {
            compactionHooks.session_before_compact = [...handlers].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, async (input: Omit<SessionBeforeCompactEvent, "signal">) => {
                    const signal = compactionSignal!.signal;
                    const event = { ...input, customInstructions: input.customInstructions ?? undefined, signal };
                    try {
                        return await handler(event, hookContext) ?? null;
                    } catch (error) {
                        reportExtensionError(event.type, error);
                        return null;
                    }
                });
                return id;
            });
        }
        if (compactedHandlers.size > 0) {
            compactionHooks.session_compact = [...compactedHandlers].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, async ({ session: snapshot, ...event }: SessionCompactEvent & { session: typeof journal }) => {
                    journal = snapshot;
                    messages = journal.messages;
                    try { await handler(event, hookContext); }
                    catch (error) { reportExtensionError(event.type, error); }
                    return null;
                });
                return id;
            });
        }
        if (compactFailedHandlers.size > 0) {
            compactionHooks.session_compact_failed = [...compactFailedHandlers].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, async (event: SessionCompactFailedEvent) => {
                    try { await handler(event, hookContext); }
                    catch (error) { reportExtensionError(event.type, error); }
                    return null;
                });
                return id;
            });
        }
        if (Object.keys(compactionHooks).length || reloading) {
            await native.request("extension.setCompactionHooks", compactionHooks);
        }
        if (messageStarts.size > 0 || reloading) {
            await native.request("extension.setMessageStartHook", [...messageStarts].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, async (event: MessageStartEvent) => {
                    try { await handler(event, hookContext); }
                    catch (error) { reportExtensionError(event.type, error); }
                    return null;
                });
                return id;
            }));
        }
        if (messageHandlers.size > 0) {
            const ids = [...messageHandlers].map((handler) => {
                const id = ++nextCallback;
                native.callbacks.set(id, async (event: MessageEndEvent) => {
                    try {
                        return await handler(event, hookContext) ?? null;
                    } catch (error) {
                        reportExtensionError(event.type, error);
                        return null;
                    }
                });
                return id;
            });
            await native.request("extension.setMessageEndHook", ids);
        } else if (reloading) {
            await native.request("extension.setMessageEndHook", null);
        }
        if (startHandlers.size > 0 || options.nativeCodemode) {
            const id = ++nextCallback;
            native.callbacks.set(id, async (input: BeforeAgentStartEvent) => {
                const systemPromptOptions = structuredClone(basePromptOptions);
                const toolsBefore = [...systemPromptOptions.selectedTools];
                const event = {
                    ...input,
                    ...(input.messageType === "user" ? { images: input.images ?? undefined } : {}),
                    systemPromptOptions,
                    get systemPrompt() { return buildSystemPrompt(systemPromptOptions); },
                };
                const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
                handlingBeforeStart = true;
                try {
                    for (const handler of [...startHandlers]) {
                        const result = await handler(event, hookContext);
                        if (result?.message) messages.push(result.message);
                        if (result?.systemPrompt !== undefined) systemPromptOptions.forceSystemPrompt = result.systemPrompt;
                    }
                } finally {
                    handlingBeforeStart = false;
                }
                if (toolsBefore.length === systemPromptOptions.selectedTools.length &&
                    toolsBefore.every((name, index) => name === systemPromptOptions.selectedTools[index])) {
                    systemPromptOptions.selectedTools = [...activeToolNames];
                } else {
                    setActiveTools(systemPromptOptions.selectedTools);
                    systemPromptOptions.selectedTools = [...activeToolNames];
                }
                systemPromptOptions.hiddenTools = [...hiddenDeclarations];
                await write;
                runSystemPrompt = event.systemPrompt;
                const sections = diffSystemPromptSections(getCurrentSystemMessage(agent.state.messages)?.sections ?? {},
                    buildSystemPromptSections(systemPromptOptions));
                return { systemPrompt: systemPromptOptions.forceSystemPrompt, sections, messages };
            });
            await native.request("extension.setBeforeStartHook", id);
        } else if (reloading) {
            await native.request("extension.setBeforeStartHook", null);
        }
    }
    await installExtensions();
    if (!options.tools && !options.nativeMcpServers && !options.nativeCodemode && !bridgedTools && !options.initialActiveToolNames?.includes("codemode")) applyToolLoadout(true);
    await write;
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
    function prompt(input: string, options?: PromptOptions, directQueue = false, customMessage?: CustomMessageEntryDraft) {
        const result = nextTurn().then(async () => {
            await write;
            if (commands.length && input.startsWith("/")) {
                const command = await native.request("session.resolveCommand", {
                    text: input, commands, queue: directQueue, expandPromptTemplates: options?.expandPromptTemplates,
                });
                if (command?.error) throw new Error(command.error);
                if (command) {
                    await native.callbacks.get(command.callback)?.(command.args);
                    pending = await native.request("faux.pending");
                    options?.preflightResult?.("handled");
                    return;
                }
            }
            await native.request("session.beginPromptPreflight");
            try {
                if (inputCallbacks.length && !customMessage) {
                    const prepared = await prepareInput({ type: "input", text: input, images: options?.images,
                        source: options?.source ?? "interactive",
                        streamingBehavior: options?.streamingBehavior }, directQueue);
                    if (!prepared) {
                        options?.preflightResult?.("handled");
                        return "handled";
                    }
                    input = prepared.text;
                    options = { ...options, images: prepared.images };
                }
                if (resources && options?.expandPromptTemplates !== false && input.startsWith("/")) {
                    const expanded = await native.request("prompt.expand", {
                        text: input, skills: resources.getSkills().skills, prompts: resources.getPrompts().prompts,
                    });
                    if (expanded.error) {
                        reportExtensionError("skill_expansion", new Error(expanded.error.message), expanded.error.path);
                    }
                    input = expanded.text;
                }
            } finally {
                await native.request("session.endPromptPreflight");
            }
            if (customMessage && isStreaming && !options?.streamingBehavior) {
                options = { ...options, streamingBehavior: "steer" };
            }
            if (!isStreaming) {
                isStreaming = true;
                onStarted = () => options?.preflightResult?.("started");
            }
            const run = Promise.withResolvers<void>();
            const queued = runSettled !== undefined;
            if (!queued) runSettled = run.promise;
            const finish = () => {
                if (!queued) runSettled = undefined;
                run.resolve();
            };
            const snapshot = await native.request("session.prompt", [input, { ...options, textBlock: true, customMessage }]).catch((error) => {
                finish();
                if (onStarted) {
                    onStarted = undefined;
                    isStreaming = false;
                }
                if (error instanceof Error && error.message.startsWith("Native AUTH:")) {
                    throw new Error(`No API key found for ${model?.provider ?? models[0].provider}.`);
                }
                throw error;
            });
            if (snapshot.queued) {
                finish();
                options?.preflightResult?.("queued");
                return "queued";
            }
            messages = snapshot.messages;
            journal = snapshot.session;
            finish();
            if (nativeMcpTools) nativeMcpTools = await native.request("session.restoreMcpToolLoads");
            hasPendingBashMessages = false;
            await write;
            pending = snapshot.pending;
            faux.state.callCount = snapshot.calls;
            lastAssistantText = snapshot.lastAssistantText ?? undefined;
            const settled = settledEvent;
            settledEvent = undefined;
            if (settled && afterSettled) {
                const triggers: CustomMessageEntryDraft[] = [];
                settledTriggers = triggers;
                try { await afterSettled(settled); }
                finally { settledTriggers = undefined; }
                for (const draft of triggers) await prompt("", undefined, false, draft);
            }
        });
        pendingPrompts.add(result);
        const done = () => { pendingPrompts.delete(result); };
        void result.then(done, done);
        return result;
    }
    async function compactSession(instructions?: string, automatic?: { reason: "threshold" | "overflow"; willRetry: boolean }) {
        const controller = new AbortController();
        standaloneCompaction = controller;
        const stream = agent.streamFunction;
        const callback = stream ? ++nextCallback : undefined;
        if (callback !== undefined && stream) {
            native.callbacks.set(callback, async (context, options, _state, selected) => {
                try {
                    return await (await stream(selected, context, {
                        ...options, signal: controller.signal, cacheRetention: "none",
                    })).result();
                } catch (error) {
                    return { callbackError: error instanceof Error ? error.message : String(error) };
                }
            });
        }
        // A replaced getAuth is the test's own resolver, so the native compaction asks it for the request auth.
        const authCallback = modelRuntime.getAuth === nativeGetAuth ? undefined : ++nextCallback;
        if (authCallback !== undefined) native.callbacks.set(authCallback, async ({ provider, id }) => {
            resolvingAuth = true;
            try {
                return { auth: (await modelRuntime.getAuth(findModel(provider, id) ?? provider, { signal: controller.signal })) ?? null };
            } catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            } finally {
                resolvingAuth = false;
            }
        });
        let run: Promise<any> | undefined;
        try {
            await write;
            if (!automatic && isStreaming) await native.request("session.abort");
            const params = { ...automatic, instructions, callback, authCallback, aborted: controller.signal.aborted };
            run = native.request(automatic ? "session.autoCompact" : "session.summarize", params);
            compactionRun = run;
            const snapshot = await run;
            if (!snapshot) return false;
            journal = snapshot.session;
            messages = journal.messages;
            pending = snapshot.pending;
            faux.state.callCount = snapshot.calls;
            lastAssistantText = snapshot.lastAssistantText ?? undefined;
            return automatic ? snapshot.willRetry : snapshot.result;
        } catch (error) {
            if (automatic && error instanceof Error && error.message.startsWith("Native AUTH:")) return false;
            if (error instanceof Error && error.message.startsWith("Native AUTH:")) {
                throw new Error(`No API key found for ${model?.provider ?? models[0].provider}.`);
            }
            throw error;
        } finally {
            if (callback !== undefined) native.callbacks.delete(callback);
            if (authCallback !== undefined) native.callbacks.delete(authCallback);
            if (standaloneCompaction === controller) standaloneCompaction = undefined;
            if (compactionRun === run) compactionRun = undefined;
        }
    }
    function recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }) {
        const recorded = write.then(async () => {
            const snapshot = await native.request("session.recordBashResult", {
                command, result, excludeFromContext: options?.excludeFromContext,
            });
            hasPendingBashMessages = snapshot.pending;
            if (!snapshot.pending) {
                journal = snapshot.session;
                messages = snapshot.messages;
            }
        });
        write = recorded;
        void recorded.catch(() => {});
        return recorded;
    }
    /** Before the first command there is nothing to ask, so that Pi's own code can read the flag without waiting. */
    let bashStarted = false;
    async function executeBash(command: string, onChunk?: (chunk: string) => void,
        options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations }) {
        bashStarted = true;
        function emitChunk(delta: string) {
            onChunk?.(delta);
            const event = { type: "bash_execution_update", id: options?.id, delta } as const;
            events.push(event);
            for (const listener of listeners) listener(event);
        }
        if (options?.operations) {
            const controller = new AbortController();
            const token = ++nextCallback;
            const begin = native.request("session.beginCustomBash", {
                command, streamToken: token, excludeFromContext: options.excludeFromContext,
            });
            const chunks: Promise<unknown>[] = [begin];
            void begin.catch(() => {});
            let accepting = true;
            let exitCode: number | null = null;
            let failure: { error: unknown } | undefined;
            bashStreams.set(token, emitChunk);
            bashSignals.set(token, controller);
            try {
                try {
                    ({ exitCode } = await options.operations.exec(command, tempDir, {
                        signal: controller.signal,
                        onData(data) {
                            if (!accepting) return;
                            const chunk = native.request("session.customBashChunk", { streamToken: token, chunk: [...data] });
                            void chunk.catch(() => {});
                            chunks.push(chunk);
                            return chunk;
                        },
                    }));
                } catch (error) {
                    failure = { error };
                } finally {
                    accepting = false;
                }
                await Promise.all(chunks);
                await write;
                const snapshot = await native.request("session.finishCustomBash", { streamToken: token, exitCode, failed: !!failure });
                if (snapshot === null) throw failure?.error;
                journal = snapshot.session;
                messages = snapshot.messages;
                return snapshot.result;
            } finally {
                bashStreams.delete(token);
                bashSignals.delete(token);
            }
        }
        await write;
        const token = ++nextCallback;
        bashStreams.set(token, emitChunk);
        try {
            const snapshot = await native.request("session.executeBash", { command, excludeFromContext: options?.excludeFromContext,
                stream: true, streamToken: token });
            journal = snapshot.session;
            messages = snapshot.messages;
            return snapshot.result;
        } finally {
            bashStreams.delete(token);
        }
    }
    async function navigateTree(targetId: string, options: NonNullable<Parameters<Harness["session"]["navigateTree"]>[1]> = {}) {
        await write;
        const preparation = await native.request("session.prepareTreeNavigation", { targetId }).catch((error: Error) => {
            if (error.message === "Native SESSION: session entry not found") throw new Error(`Entry ${targetId} not found`);
            throw error;
        });
        if (preparation.noOp) return { cancelled: false };
        const controller = new AbortController();
        navigation = controller;
        try {
            const { newLeafId, oldLeafId, commonAncestorId, entriesToSummarize } = preparation;
            const editorText = preparation.editorText ?? undefined;
            if (options.summarize && !model) throw new Error("No model available for summarization");
            const result = await beforeTree?.({
                type: "session_before_tree", signal: controller.signal,
                preparation: { ...options, targetId, oldLeafId, commonAncestorId, entriesToSummarize, userWantsSummary: options.summarize ?? false },
            });
            if (controller.signal.aborted) return { cancelled: true, aborted: true };
            if (result?.cancel) return { cancelled: true };
            if (result?.label ?? options.label) throw new Error("Unsupported native simulation: branch labels");
            let summary = options.summarize ? result?.summary : undefined;
            const fromExtension = summary !== undefined;
            if (options.summarize && !summary && entriesToSummarize.length > 0) {
                const stream = agent.streamFunction;
                const callback = stream ? ++nextCallback : undefined;
                if (callback !== undefined && stream) {
                    native.callbacks.set(callback, async (context, requestOptions, _state, routedModel) =>
                        (await stream(routedModel, context, { ...requestOptions, signal: controller.signal })).result());
                }
                try {
                    summary = await native.request("session.summarizeBranch", { entries: entriesToSummarize, callback,
                        instructions: result?.customInstructions ?? options.customInstructions,
                        replaceInstructions: result?.replaceInstructions ?? options.replaceInstructions });
                } finally {
                    if (callback !== undefined) native.callbacks.delete(callback);
                }
                if (controller.signal.aborted) return { cancelled: true, aborted: true };
            }
            journal = await native.request("session.branch", { entryId: newLeafId, summary });
            messages = journal.messages;
            if (nativeMcpTools) nativeMcpTools = await native.request("session.restoreMcpToolLoads", { branch: true });
            lastAssistantText = [...messages].reverse().find((message) => message.role === "assistant")?.content
                .filter((part) => part.type === "text").map(({ text }) => text).join("\n");
            const summaryEntry = summary ? journal.entries.find((entry: SessionEntry) => entry.id === journal.leafId) : undefined;
            await native.request("session.endTreeNavigation");
            navigation = undefined;
            await afterTree?.({ type: "session_tree", newLeafId: journal.leafId, oldLeafId, summaryEntry, fromExtension });
            return { editorText, cancelled: false, summaryEntry };
        } finally {
            if (navigation === controller) {
                await native.request("session.endTreeNavigation");
                navigation = undefined;
            }
        }
    }
    async function sendCustomMessage(
        message: Parameters<Harness["session"]["sendCustomMessage"]>[0],
        options?: Parameters<Harness["session"]["sendCustomMessage"]>[1],
    ) {
        const draft: CustomMessageEntryDraft = { ...message, type: "custom_message" };
        if (handlingBeforeStart && options?.deliverAs !== "nextTurn") {
            await native.request("session.addCustom", { draft });
            return;
        }
        if (options?.deliverAs === "nextTurn" || (!options?.triggerTurn && !isStreaming)) {
            write = write.then(async () => {
                const snapshot = await native.request("session.addCustom", { draft, nextTurn: options?.deliverAs === "nextTurn" });
                if (snapshot) {
                    journal = snapshot.session;
                    messages = journal.messages;
                }
            });
            await write;
            return;
        }
        if (options?.triggerTurn === false) {
            if (collectingCustom) collectingCustom.push(draft);
            else await native.request("session.addCustom", { draft });
            return;
        }
        await prompt("", { streamingBehavior: options?.deliverAs }, false, draft);
    }
    const session = new Proxy({
        async setModel(requested: Model, options?: { persist?: boolean }) {
            await write;
            const snapshot = await native.request("session.setModel", {
                provider: requested.provider, id: requested.id, persist: options?.persist,
                thinkingLevelMap: requested.thinkingLevelMap,
            });
            await applyModelChange(snapshot);
        },
        get model() { return model; },
        get sessionManager() { return supported.sessionManager; },
        setSessionName,
        async waitForIdle() { await native.request("session.waitForIdle"); },
        executeBash,
        recordBashResult,
        async abortBash() {
            const tokens = await native.request("session.abortCustomBash") as number[];
            for (const token of tokens) bashSignals.get(token)?.abort();
        },
        get isBashRunning() { return bashStarted && native.request("session.isCustomBashRunning"); },
        get hasPendingBashMessages() { return hasPendingBashMessages; },
        _runAutoCompaction(reason: "threshold" | "overflow", willRetry: boolean) {
            return compactSession(undefined, { reason, willRetry });
        },
        async _checkCompaction(this: { _runAutoCompaction: (reason: "threshold" | "overflow", willRetry: boolean) => Promise<unknown> }, message: unknown, skipAborted = true) {
            await write;
            const result = await native.request("session.checkCompaction", { message, skipAborted });
            if (!result) return false;
            return this._runAutoCompaction(result.reason, result.willRetry);
        },
    }, {
        get(target, key, receiver) {
            if (typeof key !== "string") return undefined;
            if (key === "then") return undefined;
            if (key in target) return Reflect.get(target, key, receiver);
            if (key === "prompt") return prompt;
            if (key === "sendCustomMessage") return sendCustomMessage;
            if (key === "navigateTree") return navigateTree;
            if (key === "sendUserMessage") return async (
                content: Parameters<Harness["session"]["sendUserMessage"]>[0],
                options?: Parameters<Harness["session"]["sendUserMessage"]>[1],
            ) => {
                await write;
                const [text, promptOptions]: [string, PromptOptions] =
                    await native.request("session.prepareUserMessage", { content, options });
                await prompt(text, promptOptions);
            };
            if (key === "messages") return messages;
            if (key === "resourceLoader") return resources ?? defaultLoader;
            if (key === "agent") return agent;
            if (key === "modelRuntime") return modelRuntime;
            if (key === "exportToHtml") return async (output?: string) => {
                await write;
                // The test may have appended to the manager it passed in, which the native journal copied when it opened.
                if (fixture && fixture.getEntries().length > journal.entries.length) {
                    writeFixture(fixture);
                    journal = await native.request("session.open", { path: sessionPath, leafId: fixture.getLeafId() });
                }
                return native.request("session.exportToHtml", { path: output });
            };
            if (key === "getSessionStats") return async () => {
                await write;
                return native.request("session.getSessionStats");
            };
            if (key === "getContextUsage") return async () => {
                await write;
                return await native.request("session.getContextUsage") ?? undefined;
            };
            if (key === "getActiveToolNames") return () => [...(nativeMcpTools?.active ?? activeToolNames)];
            if (key === "refreshMcpTools" && nativeMcpTools) return async () => {
                await write;
                nativeMcpTools = await native.request("session.refreshMcpTools");
            };
            if (key === "getCallableToolNames") return () => nativeMcpTools?.callable ?? getToolLoadout().callable.map(({ name }) => name);
            if (key === "getAllTools") return getAllTools;
            if (key === "getToolDefinition") return (name: string) => extensionTools.get(name) ?? builtins.get(name);
            if (key === "extensionRunner") return runner;
            if (key === "bindExtensions") return async (bindings: ExtensionBindings) => {
                extensionBindings = { ...extensionBindings, ...bindings };
                if (nativeMcpTools?.warning && bindings.uiContext) {
                    bindings.uiContext.notify(nativeMcpTools.warning, "warning");
                    nativeMcpTools.warning = null;
                }
                if (nativeMcpTools?.schemaWarning && bindings.uiContext) {
                    bindings.uiContext.notify(nativeMcpTools.schemaWarning, "warning");
                    nativeMcpTools.schemaWarning = null;
                }
                await write;
                journal = await native.request("session.state");
                await emitLifecycle({ type: "session_start", reason: "startup" });
                if (extensionTools.size > 0) applyToolLoadout();
                await write;
            };
            if (key === "reload") return async (options?: { beforeSessionStart?: () => void | Promise<void> }) => {
                await write;
                await native.request("session.checkReload");
                await emitLifecycle({ type: "session_shutdown", reason: "reload" });
                await write;
                journal = await native.request("session.state");
                runner = createRunner();
                extensionTools.clear();
                toolRenderers.length = 0;
                pendingNamespaces.clear();
                for (const { callback } of commands.splice(0)) native.callbacks.delete(callback);
                mcpServers.clear();
                reportedMcpServers.clear();
                await (resources ? installExtensions(true) : defaultLoader.reload());
                if (extensionBindings) {
                    await options?.beforeSessionStart?.();
                    await emitLifecycle({ type: "session_start", reason: "reload" });
                    if (extensionTools.size > 0) applyToolLoadout();
                }
                await write;
            };
            if (key === "setActiveToolsByName") return nativeMcpTools ? (names: string[]) => {
                write = write.then(async () => {
                    nativeMcpTools = await native.request("session.setActiveMcpTools", { names });
                });
                void write.catch(() => {});
                return write;
            } : setActiveTools;
            if (key === "systemPrompt" && (bridgedTools || runSystemPrompt !== undefined)) return runSystemPrompt ?? systemPrompt;
            if (key === "getLastAssistantText") return () => lastAssistantText;
            if (key === "refreshContext") return () => {
                write = write.then(async () => {
                    journal = await native.request("session.refreshContext");
                    messages = journal.messages;
                    lastAssistantText = journal.lastAssistantText ?? undefined;
                });
                void write.catch(() => {});
            };
            if (key === "thinkingLevel") return thinkingLevel;
            if (key === "getAvailableThinkingLevels") return async () => {
                await write;
                return native.request("session.getAvailableThinkingLevels", { thinkingLevelMap: model?.thinkingLevelMap });
            };
            if (key === "supportsThinking") return () => !!model?.reasoning;
            if (key === "setThinkingLevel") return (level: ThinkingLevel, options?: { persist?: boolean }) =>
                mutateThinkingLevel("session.setThinkingLevel", level, options);
            if (key === "cycleThinkingLevel") return (options?: { persist?: boolean }) =>
                mutateThinkingLevel("session.cycleThinkingLevel", undefined, options);
            if (key === "setScopedModels") return (scope: Parameters<Harness["session"]["setScopedModels"]>[0]) => {
                const references = scope.map(({ model, thinkingLevel }) => ({ model: { provider: model.provider, id: model.id }, thinkingLevel }));
                write = write.then(() => native.request("session.setScopedModels", references));
                void write.catch(() => {});
            };
            if (key === "cycleModel") return async (direction?: "forward" | "backward", options?: { persist?: boolean }) => {
                await write;
                const snapshot = await native.request("session.cycleModel", { direction, persist: options?.persist });
                if (snapshot === null) return undefined;
                await applyModelChange(snapshot);
                return { model, thinkingLevel, isScoped: snapshot.isScoped };
            };
            if (key === "compact") return (instructions?: string) => compactSession(instructions);
            if (key === "isStreaming") return isStreaming;
            if (key === "isCompacting") return isCompacting || navigation !== undefined;
            if (key === "isIdle") return !isStreaming && !isCompacting && !navigation;
            if (key === "isRetrying") return isRetrying;
            if (key === "retryAttempt") return retryAttempt;
            if (key === "steer" || key === "followUp") return (input: string, images: PromptOptions["images"],
                options?: { source?: PromptOptions["source"] }) =>
                prompt(input, { images, streamingBehavior: key, source: options?.source }, true);
            if (key === "getSteeringMessages") return () => steering;
            if (key === "getFollowUpMessages") return () => followUp;
            if (key === "pendingMessageCount") return pendingMessageCount;
            if (key === "setSteeringMode" || key === "setFollowUpMode") return (mode: string) => {
                setQueueMode(key, mode);
            };
            if (key === "abortRetry") return () => { void native.request("session.abortRetry").catch(() => {}); };
            if (key === "abortCompaction") return () => {
                standaloneCompaction?.abort();
                void native.request("session.abortCompaction").catch(() => {});
                compactionSignal?.abort();
            };
            if (key === "dispose") return () => { listeners.clear(); };
            if (key === "abort") return async () => {
                const pendingCompaction = compactionRun;
                const activeRun = runSettled;
                const abort = native.request("session.abort");
                navigation?.abort();
                standaloneCompaction?.abort();
                promptSignal?.abort();
                compactionSignal?.abort();
                await abort;
                await pendingCompaction?.catch(() => {});
                await activeRun;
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
        authStorage: {
            async read(...[provider, options]: Parameters<Harness["authStorage"]["read"]>) {
                options?.signal?.throwIfAborted();
                return (await native.request("credentials.read", { provider })) ?? undefined;
            },
            async list(...[options]: Parameters<Harness["authStorage"]["list"]>) {
                options?.signal?.throwIfAborted();
                return native.request("credentials.list");
            },
            async modify(...[provider, update, options]: Parameters<Harness["authStorage"]["modify"]>) {
                options?.signal?.throwIfAborted();
                const callback = ++nextCallback;
                native.callbacks.set(callback, async (current) => (await update(current ?? undefined)) ?? null);
                try { return (await native.request("credentials.modify", { provider, callback })) ?? undefined; }
                finally { native.callbacks.delete(callback); }
            },
            async delete(...[provider, options]: Parameters<Harness["authStorage"]["delete"]>) {
                options?.signal?.throwIfAborted();
                await native.request("credentials.delete", { provider });
            },
        },
        settingsManager: new Proxy({
            getSteeringMode: () => queueModes.steeringMode,
            getFollowUpMode: () => queueModes.followUpMode,
            getTransport: () => transport,
            getImageAutoResize: () => imageAutoResize,
            getShellCommandPrefix: () => shellCommandPrefix ?? undefined,
            getShellPath: () => shellPath ?? undefined,
            getThinkingBudgets: () => thinkingBudgets ?? undefined,
            getProviderRetrySettings: () => providerRetrySettings,
            getCompactionEnabled: () => compactionSettings.enabled,
            getCompactionReserveTokens: (model?: Model) =>
                (model && compactionSettings.models[`${model.provider}/${model.id}`]?.reserveTokens) ?? compactionSettings.reserveTokens,
            getCompactionKeepRecentTokens: (model?: Model) =>
                (model && compactionSettings.models[`${model.provider}/${model.id}`]?.keepRecentTokens) ?? compactionSettings.keepRecentTokens,
            setTransport(value: typeof transport) {
                write = write.then(async () => { transport = await native.request("settings.setTransport", value); });
                void write.catch(() => {});
            },
            isProjectTrusted: () => projectTrusted,
            setProjectTrusted(value: boolean) {
                write = write.then(async () => { projectTrusted = await native.request("settings.setProjectTrusted", value); });
                void write.catch(() => {});
            },
            getDefaultModel: () => modelSettings.defaultModel,
            getDefaultProvider: () => modelSettings.defaultProvider,
            getDefaultThinkingLevel: () => modelSettings.defaultThinkingLevel,
            getEnabledModels: () => modelSettings.enabledModels,
            getAllModelThinkingLevels: () => ({ ...modelThinkingLevels }),
            getModelThinkingLevel: (provider: string, id: string) => modelThinkingLevels[`${provider}/${id}`],
            setModelThinkingLevel: (provider: string, id: string, level: ThinkingLevel) =>
                mutateModelThinkingLevels("session.setModelThinkingLevel", provider, id, level),
            removeModelThinkingLevel: (provider: string, id: string) =>
                mutateModelThinkingLevels("settings.removeModelThinkingLevel", provider, id),
            applyOverrides: (overrides: Parameters<Harness["settingsManager"]["applyOverrides"]>[0]) => {
                for (const [key, value] of Object.entries(overrides)) {
                    const fields = key === "compaction" ? ["enabled", "reserveTokens", "keepRecentTokens", "modelOverrides"] :
                        key === "retry" ? ["enabled", "maxRetries", "baseDelayMs", "maxAgentDelayMs"] :
                        key === "codemode" ? ["mode", "inlineBudget"] : undefined;
                    if (!fields || !value || typeof value !== "object" ||
                        Object.keys(value).some((field) => !fields.includes(field))) {
                        throw new Error(`Unsupported native simulation: settings override ${key}`);
                    }
                }
                if (overrides.codemode) {
                    modelSettings = { ...modelSettings, codemode: { ...modelSettings.codemode, ...overrides.codemode } };
                }
                write = write.then(async () => { compactionSettings = await native.request("session.applySettings", overrides); });
                if (overrides.codemode && (extensionTools.size > 0 || options.nativeCodemode)) applyToolLoadout();
                void write.catch(() => {});
            },
        }, {
            get(target, key) {
                if (key in target) return Reflect.get(target, key);
                throw new Error(`Unsupported native simulation: settingsManager.${String(key)}`);
            },
        }),
        sessionManager: new Proxy({
            getCwd: () => journal.header.cwd,
            getSessionId: () => journal.header.id,
            getSessionFile: () => undefined,
            getHeader: () => journal.header,
            getSessionName,
            getLeafId: leafId,
            getLeafEntry: () => entries().find((entry: { id: string }) => entry.id === leafId()),
            getEntry: (id: string) => entries().find((entry: { id: string }) => entry.id === id),
            getEntries: entries,
            getBranch,
            getEntryCount: () => entries().length,
            branch: (id: string) => {
                const leaf = pendingLeaf = { id };
                write = write.then(async () => {
                    journal = await native.request("session.moveLeaf", { entryId: id });
                    if (pendingLeaf === leaf) pendingLeaf = undefined;
                });
                void write.catch(() => {});
            },
            buildSessionContext: () => {
                if ([...pendingEntries.values()].some((entry) => entry.type !== "message")) {
                    const { messages, thinkingLevel, model } = projectPendingEntries();
                    return { messages, thinkingLevel, model };
                }
                const pendingMessages = [...pendingEntries.values()].map((entry) => {
                    return (entry as Extract<SessionEntry, { type: "message" }>).message;
                });
                return { messages: [...journal.messages, ...pendingMessages], thinkingLevel: journal.thinkingLevel, model: journal.model };
            },
            buildSessionProjection: () => write.then(() => native.request("session.buildSessionProjection")),
            appendMessage: (message: Parameters<Harness["sessionManager"]["appendMessage"]>[0]) => {
                message = structuredClone(message);
                return appendEntry("session.appendMessage", (base) => ({ ...base, type: "message", message }), { message });
            },
            appendThinkingLevelChange: (thinkingLevel: ThinkingLevel) =>
                appendEntry("session.appendThinkingLevelChange",
                    (base) => ({ ...base, type: "thinking_level_change", thinkingLevel }), { thinkingLevel }),
            appendCustomMessageEntry: (...[customType, content, display, details]:
                Parameters<Harness["sessionManager"]["appendCustomMessageEntry"]>) => {
                const fields = structuredClone({ customType, content, display, details });
                return appendEntry("session.appendCustomMessageEntry", (base) => ({ ...base, type: "custom_message", ...fields }), fields);
            },
            appendContextEdit: (...[targetId, replacement]: Parameters<Harness["sessionManager"]["appendContextEdit"]>) => {
                replacement = structuredClone(replacement);
                return appendEntry("session.appendContextEdit", (base) => ({ ...base, type: "context_edit", targetId, replacement }),
                    { targetId, replacement });
            },
            appendCompaction: (...[summary, firstKeptEntryId, tokensBefore, details, fromHook, usage]:
                Parameters<Harness["sessionManager"]["appendCompaction"]>) => {
                const fields = structuredClone({ summary, firstKeptEntryId, tokensBefore, details, fromHook, usage });
                return appendEntry("session.appendCompaction", (base) =>
                    ({ ...base, ...fields, type: "compaction", firstKeptEntryId: firstKeptEntryId ?? base.id }), fields);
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
