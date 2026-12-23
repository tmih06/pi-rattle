// Pi's extension API and runner, over `extension_runtime.js`. The program calls `pi.call(method, args)`.
(() => {
"use strict";
const pi = globalThis.pi;
delete globalThis.pi;
const { host, later, messageOf, modules, timers, structuredClone, abortSignal, encodeText, toBase64, path } = pi;

const extensions = [];
const flagValues = new Map();
const channels = new Map();
const pendingNamespaces = new Map();
let mode = "print";
let hasUI = false;
let cwd = host("cwd");
/** Grows when the session is replaced or reloaded, which ends every ctx and pi that was handed out before. */
let generation = 0;
let promptDepth = 0;
let activePrompt;
let run;

const STALE = "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
const assertActive = (made) => { if (made !== generation) throw new Error(STALE); };
const report = (extensionPath, event, error) => {
    host("error", { extensionPath, event, error: messageOf(error), stack: error instanceof Error ? error.stack : undefined });
};
const origins = new Map();
/** The extension that each first file belongs to. */
const named = new Map();
const sourceOf = ({ path }) => ({ path, origin: "top-level", ...origins.get(path) });

// ---- What an extension registers

function createApi(extension) {
    let state = "loading";
    const made = generation;
    const pendingFlags = new Map();
    const changes = [];
    const subscriptions = [];
    const active = () => {
        if (state === "failed") throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
        assertActive(made);
    };
    const change = (apply) => { if (state === "loading") changes.push(apply); else apply(); };
    // Extensions that load later see what this one registered.
    const registrations = [];
    const register = (apply) => { if (state === "loading") registrations.push(apply); else apply(); };
    const bound = (method) => (args) => {
        active();
        if (state === "loading") throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
        return host(method, args);
    };
    const api = {
        on(event, handler) {
            active();
            const own = (...args) => handler(...args);
            extension.handlers.set(event, [...(extension.handlers.get(event) ?? []), own]);
            host("handlers.changed");
            return () => { extension.handlers.set(event, (extension.handlers.get(event) ?? []).filter((entry) => entry !== own)); };
        },
        registerTool(tool) {
            active();
            if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters))
                throw new Error(`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`);
            extension.tools.set(tool.name, tool);
            if (state !== "loading") host("tools.changed");
        },
        registerCommand(name, options) {
            active();
            if (typeof name !== "string" || name.length === 0)
                throw new Error(`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`);
            if (typeof options?.handler !== "function") throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
            extension.commands.set(name, { name, sourceInfo: sourceOf(extension), ...options });
            if (state !== "loading") host("commands.changed");
        },
        registerShortcut(shortcut, options) { active(); host("view.changed"); extension.shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options }); },
        registerFlag(name, options) {
            active();
            if (options.default !== undefined && typeof options.default !== options.type)
                throw new Error(`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`);
            extension.flags.set(name, { name, extensionPath: extension.path, ...options });
            if (options.default === undefined || flagValues.has(name)) return;
            if (state !== "loading") flagValues.set(name, options.default);
            else if (!pendingFlags.has(name)) pendingFlags.set(name, options.default);
        },
        getFlag(name) {
            active();
            if (!extension.flags.has(name)) return undefined;
            return flagValues.has(name) ? flagValues.get(name) : pendingFlags.get(name);
        },
        registerMessageRenderer(type, renderer) { active(); host("view.changed"); extension.messageRenderers.set(type, renderer); },
        registerEntryRenderer(type, renderer) { active(); host("view.changed"); extension.entryRenderers.set(type, renderer); },
        registerToolRenderer(resolver) { active(); extension.toolRenderers.push(resolver); },
        registerMarkdownTransformer(transformer, options) {
            active();
            extension.markdownTransformer = { transformer, messageTypes: new Set(options?.messageTypes ?? ["user", "assistant", "assistant-thinking"]) };
        },
        sendMessage: (message, options) => { bound("sendMessage")({ message: { ...message, content: message.content ?? [] }, options }); },
        sendUserMessage: (content, options) => { bound("sendUserMessage")({ content, options }); },
        appendEntry: (customType, data) => { bound("appendEntry")({ customType, data }); },
        appendUsage: (record) => { bound("appendUsage")(record); },
        setSessionName: (name) => { bound("setSessionName")({ name }); },
        getSessionName: () => bound("session.name")(),
        setLabel: (entryId, label) => { bound("setLabel")({ entryId, label }); },
        exec: async (command, args = [], options = {}) => {
            active();
            const { stdout, stderr, code, killed, truncated, error } = pi.runProgram(command, args, { ...options, cwd: options.cwd ?? cwd });
            return error ? { stdout, stderr: stderr || `spawn ${command} ${error}`, code: 1, killed, truncated } : { stdout, stderr, code, killed, truncated };
        },
        getActiveTools: () => bound("tools.active")(),
        getAllTools: () => bound("tools.all")().map((tool) => { const own = findTool(tool.name); return own ? describeTool(own.extension, own.tool) : tool; }),
        setActiveTools: (names) => { bound("tools.setActive")({ names }); },
        getSettings: () => bound("settings")(),
        getCommands: () => [...commands().map(({ invocationName, description, sourceInfo }) => ({ name: invocationName, description, source: "extension", sourceInfo })), ...bound("commands")()],
        setModel: async (model) => bound("setModel")({ model }),
        getThinkingLevel: () => bound("thinkingLevel")(),
        setThinkingLevel: (level) => { bound("setThinkingLevel")({ level }); },
        registerPendingNamespace(namespace, ready) {
            active();
            const entry = { namespace, ready: ready.then(() => undefined) };
            pendingNamespaces.set(namespace.name, entry);
            const end = () => { if (pendingNamespaces.get(namespace.name) === entry) pendingNamespaces.delete(namespace.name); };
            entry.ready.then(end, end);
        },
        getPendingNamespaces: () => { active(); return [...pendingNamespaces.values()]; },
        registerProvider(provider, config) {
            active();
            if (typeof provider !== "string") throw new Error("Providers with their own stream function are not supported by this build of pi");
            if (!config) throw new Error("Provider config is required when registering by name");
            if (config.streamSimple || config.oauth) throw new Error("Providers with their own stream function are not supported by this build of pi");
            change(() => host("provider.register", { name: provider, config }));
        },
        unregisterProvider(name) { active(); change(() => host("provider.unregister", { name })); },
        registerMcpServer(name, given) {
            active();
            const config = structuredClone(given);
            const error = resolveExposures(config) ?? mcpServerError(name, config);
            if (error) throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${error}`);
            const owner = mcpServers.get(name)?.extensionPath;
            if (owner !== undefined && owner !== extension.path) throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
            const namespace = (server) => server.replaceAll("-", "_");
            const clash = [...mcpServers.keys()].find((server) => server !== name && namespace(server) === namespace(name));
            if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash}"`);
            register(() => { mcpServers.set(name, { name, config, extensionPath: extension.path }); mcpServersChanged(); });
        },
        unregisterMcpServer(name) {
            active();
            register(() => { if (mcpServers.get(name)?.extensionPath === extension.path && mcpServers.delete(name)) mcpServersChanged(); });
        },
        getMcpServers() { active(); return structuredClone([...mcpServers.values()]); },
        registerVirtualModel() { active(); throw new Error("Virtual models of extensions are not supported by this build of pi"); },
        unregisterVirtualModel() { active(); },
        events: {
            emit(channel, data) { active(); for (const handler of [...(channels.get(channel) ?? [])]) handler(data); },
            on(channel, handler) {
                active();
                const own = async (data) => { try { await handler(data); } catch (error) { if (made === generation) report(extension.path, `events:${channel}`, error); } };
                const handlers = channels.get(channel) ?? new Set();
                channels.set(channel, handlers.add(own));
                const unsubscribe = () => { handlers.delete(own); };
                if (state === "loading") subscriptions.push(unsubscribe);
                return unsubscribe;
            },
        },
    };
    const commit = () => {
        for (const [name, value] of pendingFlags) if (!flagValues.has(name)) flagValues.set(name, value);
        extension.bind = () => { for (const apply of changes.splice(0)) try { apply(); } catch (error) { report(extension.path, "register_provider", error); } };
        for (const apply of registrations.splice(0)) apply();
        state = "active";
    };
    const discard = () => { state = "failed"; for (const unsubscribe of subscriptions) unsubscribe(); };
    return { api, commit, discard };
}

// ---- MCP servers that extensions register

const mcpServers = new Map();
let mcpBound = false;
const mcpReported = new Set();
function mcpServersChanged() {
    if (!mcpBound) return;
    const servers = structuredClone([...mcpServers.values()]);
    host("mcp.servers", { servers });
    void emit({ type: "mcp_servers_change", servers });
    reportMcpServers();
}
/** Reports servers that nothing connects. */
function reportMcpServers() {
    if (!mcpServers.size || host("mcp.connects") || extensions.some(({ handlers }) => handlers.get("mcp_servers_change")?.length)) return;
    for (const { name, extensionPath } of mcpServers.values()) {
        if (mcpReported.has(name)) continue;
        mcpReported.add(name);
        report(extensionPath, "register_mcp_server", new Error(`MCP server "${name}" is registered, but no loaded extension connects MCP servers; another extension may have replaced the built-in MCP support`));
    }
}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringRecord = (value) => isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
/** Gives exposures their current names. */
function resolveExposures(config) {
    if (!isRecord(config)) return undefined;
    const current = (value) => (value === "codemode-deferred" ? "codemode" : value);
    if (config.exposure !== undefined) config.exposure = current(config.exposure);
    if (isRecord(config.toolExposure)) for (const [tool, value] of Object.entries(config.toolExposure)) config.toolExposure[tool] = current(value);
}
function mcpServerError(name, config) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return `invalid server name "${name}" (use letters, digits, "_" and "-")`;
    if (!isRecord(config)) return `server "${name}" must be an object`;
    const error = mcpFieldsError(config);
    if (error === "transport") return `server "${name}" needs either "command" (stdio) or "url" (streamable HTTP)`;
    return error && `server "${name}": ${error}`;
}
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const MCP_STATELESS = "2026-07-28";
function parsedUrl(value) { try { return typeof value === "string" ? new URL(value) : undefined; } catch { return undefined; } }
function mcpOAuthError(oauth) {
    if (!isRecord(oauth)) return "oauth must be an object";
    const { clientId, clientSecret, callbackPort: port, callbackUrl, scope, clientName, clientRegistration: registration, authServerMetadataUrl } = oauth;
    if (clientId !== undefined && typeof clientId !== "string") return "oauth.clientId must be a string";
    if (clientSecret !== undefined && typeof clientSecret !== "string") return "oauth.clientSecret must be a string";
    if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) return "oauth.callbackPort must be a port number";
    const callback = parsedUrl(callbackUrl);
    if (callbackUrl !== undefined) {
        if (!callback || callback.protocol !== "http:" || !LOOPBACK.includes(callback.hostname) || callback.search || callback.hash)
            return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment";
        if (callback.port && port !== undefined && Number(callback.port) !== port) return "oauth.callbackUrl and oauth.callbackPort name different ports";
    }
    if (scope !== undefined && typeof scope !== "string") return "oauth.scope must be a string";
    if (clientName !== undefined && !(typeof clientName === "string" && clientName.trim())) return "oauth.clientName must be a non-empty string";
    if (registration !== undefined && !["auto", "dcr"].includes(registration)) {
        if (registration !== "cimd") return 'oauth.clientRegistration must be "auto", "dcr", or "cimd"';
        if (clientId !== undefined || clientName !== undefined) return 'oauth.clientRegistration "cimd" cannot be combined with oauth.clientId or oauth.clientName';
        if (callback && !(["localhost", "127.0.0.1"].includes(callback.hostname) && callback.pathname === "/callback"))
            return 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
    }
    if (authServerMetadataUrl !== undefined) {
        const url = parsedUrl(authServerMetadataUrl);
        if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.includes(url.hostname))))
            return "oauth.authServerMetadataUrl must be an https URL, or http on localhost, 127.0.0.1, or [::1]";
    }
    return undefined;
}
function mcpFieldsError({ enabled, timeout, description, protocol, type, url, command, args, env, cwd: directory, headers, oauth, exposure, toolExposure, auth }) {
    if (enabled !== undefined && typeof enabled !== "boolean") return "enabled must be a boolean";
    if (protocol !== undefined && protocol !== "auto" && protocol !== MCP_STATELESS) return `protocol must be "auto" or "${MCP_STATELESS}"`;
    if (description !== undefined && typeof description !== "string") return "description must be a string";
    if (timeout !== undefined && !(typeof timeout === "number" && timeout > 0)) return "timeout must be a positive number of seconds";
    if (type === "sse") return "legacy SSE transport is not supported; use the streamable HTTP URL";
    const http = typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http");
    if (http) {
        if (!/^https?:\/\/[^\s/?#]+/.test(url)) return "url must be an http or https URL";
        if (headers !== undefined && !isStringRecord(headers)) return "headers must map names to strings";
        const error = oauth === undefined ? undefined : mcpOAuthError(oauth);
        if (error) return error;
    } else if (typeof command === "string" && (type === undefined || type === "stdio")) {
        if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))) return "args must be an array of strings";
        if (env !== undefined && !isStringRecord(env)) return "env must map names to strings";
        if (directory !== undefined && typeof directory !== "string") return "cwd must be a string";
    } else return "transport";
    const exposures = ["codemode", "deferred", "direct", "hidden"];
    const listed = exposures.map((value) => `"${value}"`).join(", ");
    if (exposure !== undefined && !exposures.includes(exposure)) return `exposure must be one of ${listed}`;
    if (toolExposure !== undefined) {
        if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
        for (const [tool, value] of Object.entries(toolExposure)) if (!exposures.includes(value)) return `toolExposure "${tool}" must be one of ${listed}`;
    }
    if (http && auth !== undefined) {
        if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) return "auth.provider must be a provider name";
        const { protocol: scheme, hostname } = new URL(url);
        if (scheme !== "https:" && !LOOPBACK.includes(hostname)) return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
    }
    return undefined;
}

/** The extensions that ran in this program. Another session of the same directory runs them again without loading them. */
const factories = new Map();
async function load(entry, factory) {
    const file = named.get(entry) ?? entry;
    factories.set(file, factory);
    if (typeof factory !== "function") throw new Error(`Extension does not export a valid factory function: ${file}`);
    const extension = { path: file, handlers: new Map(), tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(),
        messageRenderers: new Map(), entryRenderers: new Map(), toolRenderers: [], bind() {} };
    const { api, commit, discard } = createApi(extension);
    try {
        await factory(api);
        commit();
        extensions.push(extension);
    } catch (error) {
        discard();
        throw new Error(`Failed to load extension: ${messageOf(error)}`);
    }
}

function findTool(name) {
    for (const extension of extensions) if (extension.tools.has(name)) return { extension, tool: extension.tools.get(name) };
    return undefined;
}
function describeTool(extension, tool) {
    const { name, description, parameters, outputSchema, promptGuidelines, exposure = "direct", namespace, annotations, reachesTools } = tool;
    return { name, description, parameters, outputSchema, promptGuidelines, exposure, ...(namespace ? { namespace } : {}),
        ...(annotations ? { annotations: { ...annotations } } : {}), ...(reachesTools ? { reachesTools } : {}), sourceInfo: sourceOf(extension) };
}
function commands() {
    const all = extensions.flatMap((extension) => [...extension.commands.values()]);
    const counts = new Map();
    for (const { name } of all) counts.set(name, (counts.get(name) ?? 0) + 1);
    const seen = new Map();
    const taken = new Set();
    return all.map((command) => {
        const occurrence = (seen.get(command.name) ?? 0) + 1;
        seen.set(command.name, occurrence);
        let invocationName = counts.get(command.name) > 1 ? `${command.name}:${occurrence}` : command.name;
        for (let suffix = occurrence + 1; taken.has(invocationName); suffix++) invocationName = `${command.name}:${suffix}`;
        taken.add(invocationName);
        return { ...command, invocationName };
    });
}

// ---- The context of handlers, tools and commands

const entries = () => host("session.entries");
const branch = (from) => {
    const all = new Map(entries().map((entry) => [entry.id, entry]));
    const found = [];
    for (let id = from ?? host("session.leaf"); id && all.has(id); id = all.get(id).parentId) found.unshift(all.get(id));
    return found;
};
const labels = () => {
    const found = new Map();
    for (const entry of entries()) if (entry.type === "label") { if (entry.label) found.set(entry.targetId, entry); else found.delete(entry.targetId); }
    return found;
};
const sessionManager = {
    getCwd: () => cwd,
    getSessionDir: () => { const file = host("session.file"); return file ? path.dirname(file) : host("session.directory") ?? ""; },
    getSessionId: () => host("session.id"),
    getSessionFile: () => host("session.file"),
    getSessionName: () => host("session.name"),
    getHeader: () => host("session.header") ?? null,
    getEntries: () => entries(),
    getEntry: (id) => entries().find((entry) => entry.id === id),
    getLeafId: () => host("session.leaf") ?? null,
    getLeafEntry: () => { const leaf = host("session.leaf"); return leaf ? sessionManager.getEntry(leaf) : undefined; },
    getLabel: (id) => labels().get(id)?.label,
    getBranch: branch,
    buildContextEntries: () => host("session.projection").entries,
    buildSessionProjection: () => host("session.projection"),
    getTree() {
        const named = labels();
        const nodes = new Map(entries().map((entry) => [entry.id, { entry, children: [], label: named.get(entry.id)?.label, labelTimestamp: named.get(entry.id)?.timestamp }]));
        const roots = [];
        for (const node of nodes.values()) (nodes.get(node.entry.parentId)?.children ?? roots).push(node);
        return roots;
    },
};
const modelRegistry = {
    getAll: () => host("models.all"),
    getAvailable: () => host("models.available"),
    find: (provider, id) => modelRegistry.getAll().find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => modelRegistry.getAvailable().some(({ provider }) => provider === (model.provider ?? model)),
    getProviderDisplayName: (provider) => host("models.providerName", { provider }) ?? provider,
    isUsingOAuth: () => false,
    async getApiKeyForProvider(provider) { return host("models.auth", { provider })?.apiKey; },
    async getApiKeyAndHeaders(model) {
        const auth = host("models.auth", { provider: model.provider, id: model.id });
        return auth ? { ok: true, ...auth } : { ok: false, error: `No API key found for "${model.provider}"` };
    },
    async refresh() {},
    getError: () => undefined,
    complete: async (model, context, options = {}) => complete(model, context, options),
    completeSimple: async (model, context, options = {}) => complete(model, context, options),
    registerProvider: (name, config) => host("provider.register", { name, config }),
    unregisterProvider: (name) => host("provider.unregister", { name }),
};
function complete(model, context, { signal, onPayload, onResponse, ...options } = {}) {
    if (signal?.aborted) return { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "aborted", errorMessage: "Request was aborted", timestamp: Date.now(), usage: emptyUsage() };
    return host("models.complete", { model, context, options });
}
const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

const checked = (value, name) => { if (!Number.isFinite(value)) throw new Error(`${name} must be finite`); return value; };
const limited = (value, name, most) => { if (checked(value, name) < 0 || value > most) throw new Error(`${name} must be between 0 and ${most}: ${value}`); return value; };
const indexedColor = (index) => {
    if (!Number.isInteger(index) || index < 0 || index > 255) throw new Error(`ANSI color index must be an integer from 0 to 255: ${index}`);
    return Object.freeze({ kind: "indexed", index });
};
const rgbColor = (r, g, b) => Object.freeze({ kind: "rgb", r: limited(r, "r", 255), g: limited(g, "g", 255), b: limited(b, "b", 255) });
const oklchColor = (l, c, h) => {
    checked(l, "l");
    checked(c, "c");
    checked(h, "h");
    limited(l, "l", 1);
    if (c < 0) throw new Error(`c must not be negative: ${c}`);
    return Object.freeze({ kind: "oklch", l, c, h: ((h % 360) + 360) % 360 });
};
const okhslColor = (h, s, l) => {
    checked(h, "h");
    checked(s, "s");
    checked(l, "l");
    return Object.freeze(host("color.of okhsl", { h, s: limited(s, "s", 1), l: limited(l, "l", 1) }));
};
const parseColor = (value) => {
    if (typeof value === "number") return indexedColor(value);
    const color = host("color.parse", { value });
    if (color == null) throw new Error(`Invalid color value: ${value}`);
    return Object.freeze(color);
};
const colorToRgb = (color) => { const { r, g, b } = color.kind === "rgb" ? color : host("color.rgb", { color }); return { r, g, b }; };
const colorToOklch = (color) => (color.kind === "oklch" ? { l: color.l, c: color.c, h: color.h } : host("color.oklch", { color }));
const colorToOkhsl = (color) => host("color.okhsl", { color });
const colorToHex = (color) => `#${Object.values(colorToRgb(color)).map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
const mixColors = (first, second, amount, space = "oklch") => {
    limited(amount, "amount", 1);
    if (space !== "srgb") return Object.freeze(host("color.mixed", { first, second, amount }));
    const [from, to] = [colorToRgb(first), colorToRgb(second)];
    return rgbColor(...["r", "g", "b"].map((channel) => from[channel] + (to[channel] - from[channel]) * amount));
};
const foregroundAnsi = (color, mode) => host("color.ansi", { color, mode });
const backgroundAnsi = (color, mode) => host("color.ansi", { color, mode, background: true });
const styleTextWithAnsi = (text, front, ground, options) => {
    let [before, after] = ["", ""];
    const add = (start, end) => { before += start; after = `\u001b[${end}m${after}`; };
    if (front) add(front, 39);
    if (ground) add(ground, 49);
    if (options.bold || options.dim) add(`${options.bold ? "\u001b[1m" : ""}${options.dim ? "\u001b[2m" : ""}`, 22);
    for (const [name, start, end] of [["italic", 3, 23], ["underline", 4, 24], ["inverse", 7, 27], ["strikethrough", 9, 29]]) if (options[name]) add(`\u001b[${start}m`, end);
    return `${before}${text}${after}`;
};
const styleText = (text, options, mode) => styleTextWithAnsi(text, options.fg && foregroundAnsi(options.fg, mode), options.bg && backgroundAnsi(options.bg, mode), options);

const FAINT = "\u001b[2m";
const style = (start, end) => (text) => `\u001b[${start}m${text}\u001b[${end}m`;
/** What the program knows about a theme, for `Theme` to start from. */
class Told { constructor(facts) { this.facts = facts; } }
class Theme {
    #facts;
    #given;
    constructor(fgColors, bgColors, mode, { name, sourcePath, sourceInfo, appearance, dim } = {}) {
        if (fgColors instanceof Told) this.#facts = fgColors.facts;
        else {
            this.#given = { colors: { ...fgColors, ...bgColors }, mode, name, appearance, dim };
            this.#facts = { ...host("theme.made", this.#given), name, sourcePath };
        }
        this.name = this.#facts.name;
        this.sourcePath = this.#facts.sourcePath;
        this.sourceInfo = sourceInfo;
    }
    static given(theme) { return theme.#given ?? { colors: theme.colors, mode: theme.getColorMode(), name: theme.name, appearance: theme.appearance }; }
    #start(part, color) {
        if (!Object.hasOwn(this.#facts[part], color)) throw new Error(`Unknown theme color: ${color}`);
        return this.#facts[part][color];
    }
    get appearance() { return this.#facts.appearance; }
    get colors() { return this.#facts.colors; }
    style(text, options) {
        const { fg, bg } = options;
        const faint = typeof fg === "string" && this.#facts.faint.includes(fg);
        const front = typeof fg === "string" ? this.#start("fg", fg) : fg && foregroundAnsi(fg, this.#facts.mode);
        return styleTextWithAnsi(text, faint ? front.slice(0, -FAINT.length) : front, typeof bg === "string" ? this.#start("bg", bg) : bg && backgroundAnsi(bg, this.#facts.mode), faint ? { ...options, dim: true } : options);
    }
    fg(color, text) { return `${this.#start("fg", color)}${text}\u001b[${this.#facts.faint.includes(color) ? "22;39" : "39"}m`; }
    bg(color, text) { return `${this.#start("bg", color)}${text}\u001b[49m`; }
    bold(text) { return style(1, 22)(text); }
    italic(text) { return style(3, 23)(text); }
    underline(text) { return style(4, 24)(text); }
    inverse(text) { return style(7, 27)(text); }
    strikethrough(text) { return style(9, 29)(text); }
    getFgAnsi(color) { return this.#start("fg", color); }
    getBgAnsi(color) { return this.#start("bg", color); }
    getColorMode() { return this.#facts.mode; }
    getThinkingBorderColor(level) { return (text) => this.fg(["minimal", "low", "medium", "high", "xhigh", "max"].includes(level) ? `thinking${level[0].toUpperCase()}${level.slice(1)}` : "thinkingOff", text); }
    getBashModeBorderColor() { return (text) => this.fg("bashMode", text); }
}
const shown = { version: undefined, theme: undefined, asked: false };
/** The theme of the program. It can only change while the program works, so it is asked for once after each time. */
function currentTheme() {
    if (shown.asked) return shown.theme;
    shown.asked = true;
    const version = host("theme.version");
    if (version === shown.version) return shown.theme;
    const first = shown.version === undefined;
    Object.assign(shown, { version, theme: new Theme(new Told(host("theme.current"))) });
    if (!first) for (const component of [...[...components.values()].map(({ component }) => component), ...screens]) component?.invalidate?.();
    return shown.theme;
}
const screens = new Set();
const theme = new Proxy({}, { get: (_, name) => { const value = currentTheme()[name]; return typeof value === "function" ? value.bind(shown.theme) : value; } });

async function prompting(kind, title, ask) {
    if (promptDepth++ === 0) {
        activePrompt = { kind, title };
        queueMicrotask(() => { void emit({ type: "ui_prompt_start", reason: "ui_prompt", kind, ...(title ? { title } : {}) }); });
        await undefined;
    }
    try { return await ask(); } finally {
        if (--promptDepth === 0) {
            const { kind, title } = activePrompt;
            activePrompt = undefined;
            queueMicrotask(() => { void emit({ type: "ui_prompt_end", reason: "ui_prompt", kind, ...(title ? { title } : {}) }); });
        }
    }
}
const withoutUI = {
    select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined, custom: async () => undefined,
    notify() {}, onTerminalInput: () => () => {}, setStatus() {}, setWorkingMessage() {}, setWorkingVisible() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {},
    setWidget() {}, setFooter() {}, setHeader() {}, setTitle() {}, pasteToEditor() {}, setEditorText() {}, getEditorText: () => "", addAutocompleteProvider() {},
    setEditorComponent() {}, getEditorComponent: () => undefined, theme, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }), getToolsExpanded: () => false, setToolsExpanded() {},
};
const dialogOptions = (options) => ({ timeout: options?.timeout });
const dialog = (kind, title, args, options, missing) => prompting(kind, title, () => {
    if (options?.signal?.aborted) return missing;
    const answer = host(`ui.${kind}`, { title, ...args, ...dialogOptions(options) }) ?? missing;
    shown.asked = false;
    return answer;
});
const ui = {
    ...withoutUI,
    select: (title, options, settings) => dialog("select", title, { options }, settings, undefined),
    confirm: (title, message, settings) => dialog("confirm", title, { message }, settings, false),
    input: (title, placeholder, settings) => dialog("input", title, { placeholder }, settings, undefined),
    editor: (title, prefill) => dialog("editor", title, { prefill }, undefined, undefined),
    notify: (message, type = "info") => { host("ui.notify", { message, type }); },
    setStatus: (key, text) => { host("ui.status", { key, text }); },
    setTitle: (title) => { host("ui.title", { title }); },
    setWidget: (key, content, options) => {
        if (mode === "rpc") { if (content === undefined || Array.isArray(content)) host("ui.widget", { key, lines: content, placement: options?.placement }); return; }
        setComponent(`widget:${key}`, typeof content === "function" ? content : content && (() => new TextLines(content)), { key, placement: options?.placement });
    },
    setFooter: (factory) => { if (mode === "tui") setComponent("footer", factory && ((tui, colors) => factory(tui, colors, footerData))); },
    setHeader: (factory) => { if (mode === "tui") setComponent("header", factory); },
    setWorkingMessage: (message) => { host("ui.working", { message }); },
    setWorkingVisible: (visible) => { host("ui.working", { visible }); },
    setWorkingIndicator: (options) => { host("ui.working", { indicator: options ?? null }); },
    setHiddenThinkingLabel: (label) => { host("ui.thinkingLabel", { label }); },
    pasteToEditor: (text) => { host("ui.paste", { text }); },
    setEditorText: (text) => { host("ui.setEditor", { text }); },
    getEditorText: () => host("ui.editorText") ?? "",
    getToolsExpanded: () => host("ui.expanded") ?? false,
    setToolsExpanded: (expanded) => { host("ui.setExpanded", { expanded }); },
    custom: (factory, options) => (mode === "tui" ? prompting("custom", undefined, () => runCustom(factory, options)) : Promise.resolve(undefined)),
    getAllThemes: () => host("ui.themes") ?? [],
    getTheme: (name) => { if (mode !== "tui") return undefined; const facts = host("theme.named", { name }); return facts == null ? undefined : new Theme(new Told(facts)); },
    setTheme: (theme) => {
        if (mode !== "tui") return { success: false, error: "Theme switching not supported in RPC mode" };
        const set = host("ui.theme", theme instanceof Theme ? { made: Theme.given(theme) } : { name: theme });
        shown.asked = false;
        return set;
    },
    onTerminalInput: () => () => {},
};

function createContext(extra) {
    const made = generation;
    const guarded = (read) => ({ enumerable: true, configurable: true, get() { assertActive(made); return read(); } });
    const context = Object.defineProperties({}, {
        ui: guarded(() => (hasUI ? ui : withoutUI)), mode: guarded(() => mode), hasUI: guarded(() => hasUI), cwd: guarded(() => cwd),
        sessionManager: guarded(() => sessionManager), modelRegistry: guarded(() => modelRegistry), model: guarded(() => host("model")),
        scopedModels: guarded(() => host("scopedModels") ?? []), thinkingLevel: guarded(() => host("thinkingLevel")), signal: guarded(() => run?.signal),
    });
    const method = (name, call) => { context[name] = (...args) => { assertActive(made); return call(...args); }; };
    method("isIdle", () => run === undefined);
    method("isProjectTrusted", () => host("trusted"));
    method("abort", () => { host("abort"); run?.controller.abort(); });
    method("hasPendingMessages", () => host("pending") > 0);
    method("shutdown", () => { host("shutdown"); });
    method("getContextUsage", () => host("contextUsage"));
    method("compact", (options) => {
        const id = `compaction:${++callId}`;
        callbacks.set(id, options ?? {});
        host("compact", { id, instructions: options?.customInstructions });
    });
    method("getSystemPrompt", () => host("systemPrompt") ?? "");
    return extra ? extra(context, method) : context;
}
/** What a command asks for that the program does between its steps, such as opening another session. */
const jobs = [];
/** The options of the system prompt. They are the same object, with what handlers changed in it, until the program has others. */
let knownOptions = {};
function promptOptions() {
    const options = host("systemPromptOptions");
    const source = JSON.stringify(options);
    if (knownOptions.source !== source) knownOptions = { source, options };
    return knownOptions.options;
}
function startJob(run) {
    const job = { requests: [], ended: false, notify() {} };
    job.ask = (method, args) => new Promise((resolve, reject) => { job.requests.push({ method, args, resolve, reject }); job.notify(); });
    jobs.push(job);
    void run(job).then(() => { job.ended = true; job.notify(); });
    return nextStep();
}
/** The next request of the command that runs, or that it ended. */
async function nextStep() {
    const job = jobs.at(-1);
    for (;;) {
        if (job.requests.length) { job.asked = job.requests.shift(); return { request: { method: job.asked.method, args: job.asked.args } }; }
        if (job.ended) { jobs.pop(); return { done: true }; }
        await new Promise((resolve) => { job.notify = resolve; });
    }
}
const commandContext = (job) => createContext((context, method) => {
    const replace = (name) => async (args, options) => {
        const result = await job.ask(name, args);
        if (!result.cancelled && options?.setup) await options.setup(sessionManager);
        if (!result.cancelled && options?.withSession) await options.withSession(Object.assign(commandContext(job), {
            sendMessage: async (message, settings) => { host("sendMessage", { message, options: settings }); },
            sendUserMessage: async (content, settings) => { host("sendUserMessage", { content, options: settings }); await job.ask("waitForIdle"); },
        }));
        return result;
    };
    method("getSystemPromptOptions", promptOptions);
    method("waitForIdle", async () => { await job.ask("waitForIdle"); });
    method("newSession", (options) => replace("newSession")({ parentSession: options?.parentSession }, options));
    method("fork", (entryId, options) => replace("fork")({ entryId, position: options?.position ?? "before" }, options));
    method("switchSession", (sessionPath, options) => replace("switchSession")({ sessionPath }, options));
    method("navigateTree", (targetId, options) => job.ask("navigateTree", { targetId, ...options }));
    method("reload", async () => { await job.ask("reload"); });
    return context;
});
const callbacks = new Map();
let callId = 0;

// ---- Dispatching events

const handlersOf = (type) => extensions.map((extension) => ({ extension, handlers: [...(extension.handlers.get(type) ?? [])] }));
async function each(type, dispatch) {
    for (const { extension, handlers } of handlersOf(type)) {
        for (const handler of handlers) {
            try { if (await dispatch(handler, extension) === STOP) return; } catch (error) { report(extension.path, type, error); }
        }
    }
}
const STOP = Symbol();
async function emit(event) {
    const context = createContext();
    const decides = event.type.startsWith("session_before_");
    if (event.type === "session_before_compact" || event.type === "session_before_tree") event.signal = (run?.controller ?? new pi.AbortController()).signal;
    if (event.type === "session_before_compact") event.preparation.fileOps = fileOperations(event);
    let result;
    await each(event.type, async (handler) => {
        const returned = await handler(event, context);
        if (decides && returned) { result = returned; if (result.cancel) return STOP; }
    });
    return result;
}
/** The files of the calls that a compaction summarizes and of the summary before it. */
function fileOperations({ preparation, branchEntries }) {
    const files = { read: new Set(), written: new Set(), edited: new Set() };
    const earlier = branchEntries.findLast((entry) => entry.type === "compaction");
    if (earlier && !earlier.fromHook) {
        for (const file of earlier.details?.readFiles ?? []) files.read.add(file);
        for (const file of earlier.details?.modifiedFiles ?? []) files.edited.add(file);
    }
    for (const message of [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]) {
        if (message.role !== "assistant") continue;
        for (const { type, name, arguments: args } of message.content) {
            const kind = { read: "read", write: "written", edit: "edited" }[name];
            if (type === "toolCall" && kind && typeof args?.path === "string") files[kind].add(args.path);
        }
    }
    return files;
}
async function boundary(base) {
    const context = createContext();
    let drafts = [];
    let shouldContinue = false;
    const preview = () => host("boundary", { type: base.type, entries: drafts });
    let current = preview();
    let valid = true;
    for (const { extension, handlers } of handlersOf(base.type)) {
        for (const handler of handlers) {
            try {
                const result = await handler({ ...base, entries: drafts, continue: shouldContinue, context: current }, context);
                if (result?.entries !== undefined) drafts = result.entries;
                if (result?.continue !== undefined) shouldContinue = result.continue;
            } catch (error) { report(extension.path, base.type, error); }
            try { current = preview(); valid = true; } catch (error) {
                valid = false;
                report(extension.path, base.type, new Error(`Invalid boundary entries: ${messageOf(error)}`));
            }
        }
    }
    return valid ? { entries: drafts, continue: shouldContinue } : { entries: [], continue: false };
}
function restoreSystem(current, visible, returned) {
    const kept = [];
    let position = 0;
    const place = new Map(visible.map((message, index) => [message, index]));
    const systems = [];
    for (const message of current) { if (message.role === "system") systems.push({ message, before: position }); else position++; }
    let next = 0;
    const flush = (limit) => { while (next < systems.length && systems[next].before <= limit) kept.push(systems[next++].message); };
    flush(0);
    for (const message of returned) {
        const index = place.get(message);
        if (index !== undefined) flush(index);
        kept.push(message);
    }
    flush(Infinity);
    return kept;
}
const dispatchers = {
    turn_end: boundary,
    agent_before_settle: boundary,
    async message_end(event) {
        const context = createContext();
        let message = event.message;
        let modified = false;
        await each("message_end", async (handler, extension) => {
            const result = await handler({ ...event, message }, context);
            if (!result?.message) return;
            if (result.message.role !== message.role) { report(extension.path, "message_end", new Error("message_end handlers must return a message with the same role")); return; }
            message = result.message;
            modified = true;
        });
        return modified ? { message } : undefined;
    },
    async tool_result(event) {
        const context = createContext();
        const current = { ...event };
        let modified = false;
        await each("tool_result", async (handler) => {
            const result = await handler(current, context);
            if (!result) return;
            if (result.content !== undefined && result.structuredContent === undefined) delete current.structuredContent;
            for (const key of ["content", "details", "structuredContent", "isError", "usage"]) if (result[key] !== undefined) { current[key] = result[key]; modified = true; }
        });
        if (!modified) return undefined;
        const { content, details, structuredContent, isError, usage } = current;
        return { content, details, structuredContent, isError, usage };
    },
    async tool_call(event) {
        const context = createContext();
        let result;
        for (const { handlers } of handlersOf("tool_call")) {
            for (const handler of handlers) {
                let returned;
                try { returned = await handler(event, context); } catch (error) { return { input: event.input, error: error instanceof Error ? error.message : `Extension failed, blocking execution: ${String(error)}` }; }
                if (returned) { result = returned; if (result.block) return { ...result, input: event.input }; }
            }
        }
        return { ...result, input: event.input };
    },
    async user_bash(event) {
        const context = createContext();
        operations = undefined;
        for (const { extension, handlers } of handlersOf("user_bash")) {
            for (const handler of handlers) {
                try {
                    const result = await handler(event, context);
                    if (result === undefined) continue;
                    if (result?.result === undefined && typeof result?.operations?.exec === "function") { operations = result.operations; return { operations: true }; }
                    const value = result?.result;
                    if (result?.operations === undefined && value && typeof value.output === "string" && (value.exitCode === undefined || typeof value.exitCode === "number")
                        && "exitCode" in value && typeof value.cancelled === "boolean" && typeof value.truncated === "boolean"
                        && ["fullOutputPath", "fullOutputError"].every((key) => value[key] === undefined || typeof value[key] === "string")) return { result: value };
                    throw new Error("Invalid user_bash handler result: return undefined for local execution or exactly one valid { operations } or { result } object");
                } catch (error) {
                    report(extension.path, "user_bash", error);
                    throw error;
                }
            }
        }
        return undefined;
    },
    async context({ messages }) {
        const context = createContext();
        let current = messages;
        await each("context", async (handler) => {
            const visible = current.filter((message) => message.role !== "system");
            const snapshot = visible.slice();
            const result = await handler({ type: "context", messages: visible }, context);
            const returned = result?.messages ?? (visible.length === snapshot.length && visible.every((message, index) => message === snapshot[index]) ? undefined : visible);
            if (returned) current = restoreSystem(current, snapshot, returned);
        });
        await each("context_with_system", async (handler, extension) => {
            const led = current[0]?.role === "system";
            current = (await handler({ type: "context_with_system", messages: current }, context))?.messages ?? current;
            if (led && current[0]?.role !== "system") report(extension.path, "context_with_system", new Error("Handler removed the leading system message; the request has no prompt or initial tool declarations. Keep it at index 0 or replace a dropped prefix with getCurrentSystemMessage()."));
        });
        return { messages: current };
    },
    async before_provider_request({ payload }) {
        const context = createContext();
        let current = payload;
        await each("before_provider_request", async (handler) => {
            const result = await handler({ type: "before_provider_request", payload: current }, context);
            if (result !== undefined) current = result;
        });
        return { payload: current };
    },
    async before_provider_headers({ headers }) {
        const context = createContext();
        await each("before_provider_headers", (handler) => handler({ type: "before_provider_headers", headers }, context));
        return { headers };
    },
    async before_agent_start({ options, ...trigger }) {
        const render = () => host("renderSystemPrompt", { options });
        const context = createContext((own, method) => { method("getSystemPrompt", render); return own; });
        const before = JSON.stringify(options);
        const messages = [];
        await each("before_agent_start", async (handler) => {
            const result = await handler({ ...trigger, type: "before_agent_start", get systemPrompt() { return render(); }, systemPromptOptions: options }, context);
            if (result?.message) messages.push(result.message);
            if (result && result.systemPrompt !== undefined) options.forceSystemPrompt = result.systemPrompt;
        });
        return { messages, options: JSON.stringify(options) === before ? undefined : options };
    },
    async input({ text, images, source, streamingBehavior }) {
        const context = createContext();
        const now = { text, images };
        let handled = false;
        await each("input", async (handler) => {
            const result = await handler({ type: "input", text: now.text, images: now.images, source, streamingBehavior }, context);
            if (result?.action === "handled") { handled = true; return STOP; }
            if (result?.action === "transform") { now.text = result.text; now.images = result.images ?? now.images; }
        });
        return handled ? { action: "handled" } : now.text !== text || now.images !== images ? { action: "transform", ...now } : { action: "continue" };
    },
    async session_start(event) {
        const result = await emit(event);
        reportMcpServers();
        return result;
    },
    async resources_discover(event) {
        const context = createContext();
        const found = { skillPaths: [], promptPaths: [], themePaths: [] };
        await each("resources_discover", async (handler, extension) => {
            const result = await handler(event, context);
            const source = { source: `extension:${path.basename(extension.path).replace(/\.(ts|js)$/, "")}`, baseDir: path.dirname(extension.path) };
            for (const key of Object.keys(found)) found[key].push(...(result?.[key] ?? []).map((path) => ({ path, ...source })));
        });
        return found;
    },
};
let operations;

// ---- Custom components, drawn by the terminal

const components = new Map();
const keybindings = { matches: (data, action) => host("key.action", { data, action }), getKeys: (action) => host("keys", { action }), getEffectiveConfig: () => ({}) };
const footerData = { getGitBranch: () => host("git.branch") ?? null, getExtensionStatuses: () => new Map(Object.entries(host("ui.statuses") ?? {})), getAvailableProviderCount: () => host("providers.count") ?? 0, onBranchChange: () => () => {} };
const tui = {
    requestRender() { host("ui.render"); }, get terminal() { return host("size"); }, get columns() { return host("size").columns; }, get rows() { return host("size").rows; },
    setFocus() {}, addInputListener: () => () => {}, removeInputListener() {}, stop() {}, start() {}, invalidate() {}, showOverlay: () => ({ hide() {}, setHidden() {}, isHidden: () => false }),
};
function setComponent(slot, factory, details) {
    components.get(slot)?.component.dispose?.();
    components.delete(slot);
    if (factory) components.set(slot, { component: factory(tui, theme), ...details });
    host("ui.component", { slot, ...details, removed: !factory });
}
const draw = (component, width) => (currentTheme(), component).render(width).flatMap((line) => String(line).split("\n"));
async function runCustom(factory) {
    let result;
    let done = false;
    const component = await factory(tui, theme, keybindings, (value) => { result = value; done = true; });
    if (component && "focused" in component) component.focused = true;
    screens.add(component);
    try {
        while (!done) {
            await undefined;
            const next = host("ui.custom", { lines: draw(component, host("size").columns), wait: pi.due() });
            shown.asked = false;
            if (next === undefined) return undefined;
            for (const data of next.input ?? []) {
                if (done) break;
                component.handleInput?.(data);
            }
            pi.tick();
            for (let turn = 0; turn < 8; turn++) await undefined;
        }
    } finally {
        screens.delete(component);
        component?.dispose?.();
        host("ui.custom", { closed: true });
    }
    return result;
}
pi.interrupt = () => { run?.controller.abort(); };
pi.due = () => {
    const next = [...timers.values()].reduce((least, { at }) => Math.min(least, at), Infinity);
    return next === Infinity ? undefined : Math.max(0, Math.ceil(next - performance.now()));
};
pi.tick = () => {
    const now = performance.now();
    for (const timer of [...timers.values()].filter(({ at }) => at <= now).sort((left, right) => left.at - right.at)) {
        if (!timers.has(timer.id)) continue;
        if (timer.every) timer.at = now + timer.every; else timers.delete(timer.id);
        try { timer.fn(...timer.args); } catch (error) { report("<runtime>", "timer", error); }
    }
    pi.announce();
};

function rendered(component, width) { return component ? draw(component, width) : undefined; }
const RENDER_OPTIONS = { keyText: (action) => host("key.text", { action }), keyHint: (action, description) => `${theme.fg("dim", host("key.text", { action }))}${theme.fg("muted", ` ${description}`)}` };
const toolStates = new Map();
const CALL_LIMIT = 100;
const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
/** A tool call without a renderer: its name and arguments. */
function callText(name, args, expanded) {
    const header = theme.fg("toolTitle", theme.bold(name));
    const entries = args == null ? [] : typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [["args", args]];
    if (entries.length === 0) return header;
    if (expanded) {
        const lines = entries.map(([key, value]) => `  ${key}: ${(typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value)).replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ")}`);
        return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
    }
    const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
    return `${header} ${theme.fg("muted", pairs.length > CALL_LIMIT ? `${pairs.slice(0, CALL_LIMIT - 3)}...` : pairs)}`;
}
function resultText({ content }, expanded) {
    const output = content.map((block) => (block.type === "text" ? block.text : "")).filter((text) => text !== "").join("\n").replace(/\r/g, "").replace(/\u001b\[[\d;]*m/g, "");
    if (!output) return undefined;
    const lines = output.split("\n");
    const shown = expanded ? lines : lines.slice(0, 10);
    const text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
    const rest = lines.length - shown.length;
    return new Text(rest ? `${text}${theme.fg("muted", `\n... (${rest} more lines,`)} ${RENDER_OPTIONS.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}` : text, 0, 0);
}

// ---- Tools that reach other tools

function loadoutOf({ declared, callable, registered }) {
    const tools = new Map(registered.map((tool) => [tool.name, tool]));
    const named = (names) => names.flatMap((name) => tools.get(name) ?? []);
    return { declared: named(declared), callable: named(callable), registered, getExposure: (name) => tools.get(name)?.exposure ?? "direct",
        getNamespace: (name) => tools.get(name)?.namespace, getPromptGuidelines: (name) => tools.get(name)?.promptGuidelines ?? [] };
}
const toolContext = (id, signal) => createContext((own) => Object.defineProperties(own, {
    tools: { get: () => host("tools.callable") },
    executeTool: { value: (name, args, options = {}) => executeNested(id, name, args, { ...options, signal: options.signal ?? signal }) },
}));
const failedCall = (message, more) => ({ result: { content: [{ type: "text", text: message }], details: {}, ...more }, isError: true });
/** Runs the call of a tool that the call `caller` made, with the checks and handlers of the model's own calls. */
async function executeNested(caller, name, args, { signal, onUpdate }) {
    const toolCall = { type: "toolCall", id: host("nested.start", { caller, name, args: args ?? {} }), name, arguments: args ?? {} };
    const tell = async (type, fields) => {
        const event = { type, toolCallId: toolCall.id, toolName: name, ...fields, parentToolCallId: caller };
        await emit(event);
        host("nested.event", event);
    };
    await tell("tool_execution_start", { args: toolCall.arguments });
    const outcome = await runNested(toolCall, caller, signal, async (partialResult) => {
        onUpdate?.(partialResult);
        await tell("tool_execution_update", { args: toolCall.arguments, partialResult });
    });
    host("nested.end", { id: toolCall.id, result: outcome.result, isError: outcome.isError });
    await tell("tool_execution_end", outcome);
    return { toolCall, ...outcome };
}
async function runNested({ id, name, arguments: args }, caller, signal, onUpdate) {
    if (signal?.aborted) return failedCall("Operation aborted");
    if (!host("tools.callable").some((tool) => tool.name === name)) return failedCall(`Tool ${name} not found`);
    const { tool } = findTool(name) ?? {};
    const about = { toolName: name, toolCallId: id, parentToolCallId: caller };
    let input;
    try {
        input = host("tools.validate", { name, args: tool?.prepareArguments ? tool.prepareArguments(args) : args, own: Boolean(tool) });
        const decided = await dispatchers.tool_call({ type: "tool_call", ...about, input });
        if (signal?.aborted) return failedCall("Operation aborted");
        if (decided.error !== undefined) return failedCall(decided.error);
        if (decided.block) return failedCall(decided.reason || "Tool execution was blocked", decided.terminate === true ? { terminate: true } : {});
        input = decided.input;
    } catch (error) { return failedCall(messageOf(error)); }
    const started = performance.now();
    const updates = [];
    let result;
    let isError = false;
    try {
        result = tool ? await tool.execute(id, input, signal, (partial) => { updates.push(onUpdate(partial)); }, toolContext(id, signal)) : host("tools.execute", { name, args: input });
        isError = result.isError === true;
    } catch (error) { ({ result, isError } = failedCall(messageOf(error))); }
    const durationMs = Math.round(performance.now() - started);
    await Promise.all(updates);
    try {
        const { content, details, structuredContent, usage } = result;
        const changed = await dispatchers.tool_result({ type: "tool_result", ...about, input, content, details, ...(structuredContent === undefined ? {} : { structuredContent }), isError, usage });
        if (changed) {
            result = { ...result, content: changed.content ?? content, details: changed.details ?? details, usage: changed.usage ?? usage };
            if (changed.structuredContent === undefined) delete result.structuredContent; else result.structuredContent = changed.structuredContent;
            isError = changed.isError ?? isError;
        }
    } catch (error) { ({ result, isError } = failedCall(messageOf(error))); }
    return { result, isError, durationMs };
}

// ---- What the program calls

const methods = {
    bind(settings) {
        ({ mode, hasUI } = settings);
        cwd = settings.cwd ?? cwd;
        for (const extension of extensions) extension.bind();
        mcpBound = true;
    },
    handles: () => [...new Set((mcpServers.size ? ["session_start"] : []).concat(extensions.flatMap(({ handlers }) => [...handlers].filter(([, list]) => list.length).map(([type]) => type))))],
    event: (event) => (dispatchers[event.type] ?? emit)(event),
    run({ active }) {
        if (active) { const controller = new pi.AbortController(); run = { controller, signal: controller.signal }; } else run = undefined;
    },
    aborted() { run?.controller.abort(); },
    tools: () => Object.fromEntries(extensions.toReversed().flatMap((extension) => [...extension.tools.values()].map((tool) => [tool.name, { ...tool, sourceInfo: undefined, reaches: typeof tool.reachesTools === "function" || undefined, adjusts: typeof tool.prepareLoadout === "function" || undefined, guides: typeof tool.directCallError === "function" || undefined }]))),
    prepare({ name, args }) { const { tool } = findTool(name) ?? {}; return tool?.prepareArguments ? { args: tool.prepareArguments(args) } : undefined; },
    async tool({ name, id, args }) {
        const { tool } = findTool(name) ?? {};
        if (!tool) return undefined;
        const signal = run?.signal;
        const result = await tool.execute(id, args, signal, (partial) => { host("tool.update", { id, name, args, partial }); }, toolContext(id, signal));
        return { result };
    },
    /** What the active tools change about how the model sees the tools. */
    loadout(given) {
        const loadout = loadoutOf(given);
        const changes = { descriptions: {}, hidden: [] };
        for (const name of given.declared) {
            const { extension, tool } = findTool(name) ?? {};
            if (!tool?.prepareLoadout) continue;
            try {
                const { descriptions, hiddenDeclarations } = tool.prepareLoadout(loadout) ?? {};
                Object.assign(changes.descriptions, descriptions);
                changes.hidden.push(...(hiddenDeclarations ?? []));
            } catch (error) { report(extension.path, "prepare_loadout", error); }
        }
        return changes;
    },
    /** What an active tool says about the model's call of a tool that is not there. */
    missing({ name, ...given }) {
        for (const active of given.declared) {
            const { extension, tool } = findTool(active) ?? {};
            if (!tool?.directCallError) continue;
            try {
                const error = tool.directCallError(name, loadoutOf(given));
                if (error !== undefined) return error;
            } catch (error) { report(extension.path, "direct_call_error", error); }
        }
        return undefined;
    },
    /** Tools and flags that two extensions define. */
    conflicts() {
        const found = [];
        for (const [kind, spelled] of [["tools", (name) => `Tool "${name}"`], ["flags", (name) => `Flag "--${name}"`]]) {
            const owners = new Map();
            for (const extension of extensions) for (const name of extension[kind].keys()) {
                if (owners.has(name)) found.push({ path: extension.path, message: `${spelled(name)} conflicts with ${owners.get(name)}` });
                else owners.set(name, extension.path);
            }
        }
        return found;
    },
    commands: () => commands().map(({ invocationName, description, sourceInfo, getArgumentCompletions }) => ({ name: invocationName, description, sourceInfo, completes: typeof getArgumentCompletions === "function" })),
    async complete({ name, prefix }) { return (await commands().find(({ invocationName }) => invocationName === name)?.getArgumentCompletions?.(prefix)) ?? undefined; },
    async command({ name, args }) {
        const command = commands().find(({ invocationName }) => invocationName === name);
        if (!command) return undefined;
        return startJob(async (job) => {
            try { await command.handler(args, commandContext(job)); } catch (error) { report(`command:${name}`, "command", new Error(messageOf(error))); }
        });
    },
    answer({ value, error }) {
        const { asked } = jobs.at(-1);
        if (error === undefined) asked.resolve(value); else asked.reject(new Error(error));
        return nextStep();
    },
    shortcuts: () => extensions.flatMap(({ shortcuts }) => [...shortcuts.values()].map(({ shortcut, description, extensionPath }) => ({ shortcut, description, extensionPath }))),
    async shortcut({ key }) {
        for (const extension of extensions.toReversed()) for (const [shortcut, { handler, extensionPath }] of extension.shortcuts) {
            if (shortcut.toLowerCase() !== key) continue;
            try { await handler(createContext()); } catch (error) { report(extensionPath, "shortcut", new Error(`Shortcut handler error: ${messageOf(error)}`)); }
            return true;
        }
        return false;
    },
    flags: () => [...new Map(extensions.toReversed().flatMap(({ flags }) => [...flags].toReversed())).values()].reverse(),
    setFlag({ name, value }) { flagValues.set(name, value); },
    async bash({ command, cwd: directory }) {
        const own = operations;
        operations = undefined;
        let active = true;
        const signal = Object.create(pi.AbortSignal.prototype);
        const controller = new pi.AbortController();
        void signal;
        Object.defineProperty(controller.signal, "aborted", { get: () => active && host("bash.cancelled") });
        try {
            const result = await own.exec(command, directory, { signal: controller.signal, onData: (data) => {
                if (!active) return;
                if (!ArrayBuffer.isView(data)) throw new TypeError("expected Bash output bytes");
                host("bash.data", { data: toBase64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) });
            } });
            return { exitCode: result?.exitCode ?? null };
        } finally { active = false; }
    },
    settled({ id, result, error }) {
        const options = callbacks.get(id);
        callbacks.delete(id);
        if (error !== undefined) options?.onError?.(new Error(error)); else options?.onComplete?.(result);
    },
    /** What extensions draw in the transcript. */
    renderers: () => ({
        tools: [...new Set(extensions.flatMap(({ tools }) => [...tools.values()].filter((tool) => !BUILTIN_TOOLS.includes(tool.name) || tool.renderCall || tool.renderResult).map(({ name }) => name)))],
        messages: extensions.flatMap(({ messageRenderers }) => [...messageRenderers.keys()]), entries: extensions.flatMap(({ entryRenderers }) => [...entryRenderers.keys()]),
    }),
    renderMessage({ message, expanded, outputPad, width }) {
        for (const extension of extensions) {
            const renderer = extension.messageRenderers.get(message.customType);
            if (!renderer) continue;
            try {
                const component = renderer(message, { expanded, outputPad, ...RENDER_OPTIONS }, theme);
                return component && ["", ...draw(component, width)];
            } catch { return undefined; }
        }
    },
    renderEntry({ entry, expanded, outputPad, width }) {
        for (const extension of extensions) {
            const renderer = extension.entryRenderers.get(entry.customType);
            if (!renderer) continue;
            let component;
            try { component = renderer(entry, { expanded, ...RENDER_OPTIONS }, theme); } catch (error) {
                component = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
                component.addChild(new Text(theme.fg("error", `[${entry.customType}] renderer failed: ${messageOf(error)}`), 0, 0));
            }
            return component && ["", ...draw(component, width)];
        }
    },
    renderTool({ id, name, args, result, expanded, isPartial, outputPad, width }) {
        const { tool } = findTool(name) ?? {};
        if (!tool) return undefined;
        const kept = toolStates.get(id) ?? { state: {}, last: {} };
        toolStates.set(id, kept);
        const isError = result?.isError ?? false;
        const context = { args, toolCallId: id, invalidate() { host("ui.render", { id }); }, state: kept.state, cwd, expanded, isPartial, executionStarted: result !== undefined, argsComplete: result !== undefined,
            showImages: true, isError, durationMs: isPartial ? undefined : result?.durationMs, outputPad, ...RENDER_OPTIONS };
        const own = tool.renderShell === "self";
        const fill = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
        const shell = own ? new Container() : new Box(outputPad, 1, (text) => theme.bg(fill, text));
        const add = (part, render, fallback) => {
            let component;
            try {
                if (render) component = kept.last[part] = render({ ...context, lastComponent: kept.last[part] });
            } catch { kept.last[part] = component = undefined; }
            component ??= fallback();
            if (component) shell.addChild(component);
        };
        add("call", tool.renderCall && ((context) => tool.renderCall(args, theme, context)), () => new Text(callText(name, args, expanded), 0, 0));
        if (result) add("result", tool.renderResult && ((context) => tool.renderResult({ content: result.content, details: result.details }, { expanded, isPartial }, theme, context)), () => resultText(result, expanded));
        const lines = draw(shell, width);
        return own && lines.length === 0 ? [] : ["", ...lines];
    },
    component({ slot, width }) { return rendered(components.get(slot)?.component, width); },
    due: () => pi.due(),
    tick: () => { pi.tick(); },
    invalidate() { generation++; for (const { component } of components.values()) component.dispose?.(); components.clear(); channels.clear(); },
    /** Makes room for the extensions of another session. */
    renew() { extensions.length = 0; flagValues.clear(); pendingNamespaces.clear(); mcpServers.clear(); mcpReported.clear(); mcpBound = false; },
    mcpServers: () => [...mcpServers.values()],
    /** Where the user or the program found an extension: `source`, `scope` and `baseDir`. */
    origin({ path, entry, ...origin }) { origins.set(path, origin); named.set(entry, path); },
    async again(file) {
        if (!factories.has(file)) return false;
        await load(file, factories.get(file));
        return true;
    },
};

// ---- The modules that extensions import

const kind = (type, fields, options) => ({ ...(type === undefined ? {} : { type }), ...fields, ...options });
const OPTIONAL = Symbol("optional");
const hide = (schema) => { const copy = { ...schema }; Object.defineProperty(copy, OPTIONAL, { value: true, enumerable: false }); return copy; };
const required = (schema) => ({ ...schema });
const objectOf = (properties, options) => {
    const names = Object.keys(properties).filter((name) => !properties[name][OPTIONAL]);
    return kind("object", { ...(names.length ? { required: names } : {}), properties }, options);
};
const eachProperty = (schema, map, options) => {
    const { type, required: names, properties, ...rest } = schema;
    void type; void names;
    return objectOf(Object.fromEntries(Object.entries(properties).flatMap(([name, value]) => map(name, value))), { ...rest, ...options });
};
const Type = {
    Any: (options) => kind(undefined, {}, options), Unknown: (options) => kind(undefined, {}, options),
    String: (options) => kind("string", {}, options), Number: (options) => kind("number", {}, options), Integer: (options) => kind("integer", {}, options),
    Boolean: (options) => kind("boolean", {}, options), Null: (options) => kind("null", {}, options), Never: (options) => ({ not: {}, ...options }),
    Literal: (value, options) => kind(typeof value, { const: value }, options),
    Array: (items, options) => kind("array", { items }, options),
    Tuple: (items, options) => kind("array", { additionalItems: false, items, minItems: items.length }, options),
    Object: objectOf,
    Union: (anyOf, options) => ({ anyOf, ...options }), Intersect: (allOf, options) => ({ allOf, ...options }),
    Enum: (values, options) => ({ enum: Array.isArray(values) ? values : Object.values(values), ...options }),
    Record: (key, value, options) => key.anyOf || key.enum
        ? objectOf(Object.fromEntries((key.enum ?? key.anyOf.map((entry) => entry.const)).map((name) => [name, value])), options)
        : kind("object", { patternProperties: { [key.pattern ?? (key.type === "string" ? "^.*$" : key.type === "integer" ? "^-?(?:0|[1-9][0-9]*)$" : "^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$")]: value } }, options),
    Optional: hide, Readonly: (schema) => schema, Unsafe: (schema) => ({ ...schema }), Ref: ($ref, options) => ({ $ref, ...options }),
    Partial: (schema, options) => eachProperty(schema, (name, value) => [[name, hide(value)]], options),
    Required: (schema, options) => eachProperty(schema, (name, value) => [[name, required(value)]], options),
    Pick: (schema, names, options) => eachProperty(schema, (name, value) => (names.includes(name) ? [[name, value]] : []), options),
    Omit: (schema, names, options) => eachProperty(schema, (name, value) => (names.includes(name) ? [] : [[name, value]]), options),
    KeyOf: (schema) => ({ anyOf: Object.keys(schema.properties).map((name) => Type.Literal(name)) }),
};
const StringEnum = (values, options) => ({ type: "string", enum: values, ...(options?.description && { description: options.description }), ...(options?.default && { default: options.default }) });

const width = (text) => host("text.width", { text });
const truncateToWidth = (text, limit, ellipsis = "...", pad = false) => host("text.truncate", { text, limit, ellipsis, pad });
const wrapTextWithAnsi = (text, columns) => host("text.wrap", { text, width: columns });
const background = (line, columns, fill) => fill(line + " ".repeat(Math.max(0, columns - width(line))));
class Text {
    constructor(text = "", paddingX = 1, paddingY = 1, fill) { Object.assign(this, { text, paddingX, paddingY, fill }); }
    setText(text) { this.text = text; }
    setCustomBgFn(fill) { this.fill = fill; }
    setPaddingX(paddingX) { this.paddingX = paddingX; }
    invalidate() {}
    render(columns) {
        if (!this.text || this.text.trim() === "") return [];
        const padding = Math.min(this.paddingX, Math.max(0, Math.floor((columns - 1) / 2)));
        const margin = " ".repeat(padding);
        const fill = this.fill ?? ((line) => line);
        const lines = wrapTextWithAnsi(this.text.replace(/\t/g, "   "), Math.max(1, columns - padding * 2)).map((line) => background(margin + line + margin, columns, fill));
        const empty = Array.from({ length: this.paddingY }, () => background("", columns, fill));
        return [...empty, ...lines, ...empty];
    }
}
class TextLines { constructor(lines) { this.lines = lines.length > 10 ? [...lines.slice(0, 10), theme.fg("muted", "... (widget truncated)")] : lines; } invalidate() {} render(columns) { return this.lines.flatMap((line) => new Text(line, 1, 0).render(columns)); } }
class TruncatedText {
    constructor(text, paddingX = 0, paddingY = 0) { Object.assign(this, { text, paddingX, paddingY }); }
    invalidate() {}
    render(columns) {
        const line = " ".repeat(this.paddingX) + truncateToWidth(this.text.split("\n")[0], Math.max(1, columns - this.paddingX * 2)) + " ".repeat(this.paddingX);
        const empty = Array.from({ length: this.paddingY }, () => " ".repeat(columns));
        return [...empty, background(line, columns, (text) => text), ...empty];
    }
}
class Spacer {
    constructor(lines = 1) { this.lines = lines; }
    setLines(lines) { this.lines = lines; }
    invalidate() {}
    render() { return Array.from({ length: Math.max(0, Math.ceil(this.lines)) }, () => ""); }
}
class Container {
    children = [];
    addChild(child) { this.children.push(child); }
    removeChild(child) { const index = this.children.indexOf(child); if (index !== -1) this.children.splice(index, 1); }
    clear() { this.children = []; }
    invalidate() { for (const child of this.children) child.invalidate?.(); }
    render(columns) { return this.children.flatMap((child) => child.render(columns)); }
}
class Box extends Container {
    constructor(paddingX = 1, paddingY = 1, fill) { super(); Object.assign(this, { paddingX, paddingY, fill }); }
    setBgFn(fill) { this.fill = fill; }
    setPaddingX(paddingX) { this.paddingX = paddingX; }
    render(columns) {
        const lines = super.render(Math.max(1, columns - this.paddingX * 2));
        if (lines.length === 0) return [];
        const fill = this.fill ?? ((line) => line);
        const empty = Array.from({ length: this.paddingY }, () => background("", columns, fill));
        return [...empty, ...lines.map((line) => background(" ".repeat(this.paddingX) + line, columns, fill)), ...empty];
    }
}
class Markdown {
    constructor(text, paddingX = 1, paddingY = 0) { Object.assign(this, { text, paddingX, paddingY }); }
    setText(text) { this.text = text; }
    invalidate() {}
    render(columns) { return host("text.markdown", { text: this.text, width: columns, paddingX: this.paddingX, paddingY: this.paddingY }); }
}
class DynamicBorder { constructor(color = (text) => theme.fg("border", text)) { this.color = color; } invalidate() {} render(columns) { return [this.color("─".repeat(Math.max(1, columns)))]; } }
const visibleRange = (selected, shown, most) => {
    const start = Math.max(0, Math.min(selected - Math.floor(most / 2), shown - most));
    return [start, Math.min(start + most, shown)];
};
/** The item that a page key selects. */
const selectPage = (data, selected, count, most) => {
    const step = keybindings.matches(data, "tui.select.pageUp") ? -most : keybindings.matches(data, "tui.select.pageDown") ? most : undefined;
    return step && Math.max(0, Math.min(count - 1, selected + step));
};
class SelectList {
    selected = 0;
    constructor(items, maxVisible, listTheme, layout = {}) { Object.assign(this, { items, shown: items, maxVisible, theme: listTheme, layout }); }
    setFilter(query) { this.shown = this.items.filter(({ value }) => value.toLowerCase().startsWith(query.toLowerCase())); this.selected = 0; }
    setSelectedIndex(index) { this.selected = Math.max(0, Math.min(index, this.shown.length - 1)); }
    getSelectedItem() { return this.shown[this.selected] ?? null; }
    invalidate() {}
    #label(item, isSelected, maxWidth, columnWidth) {
        const text = item.label || item.value;
        return truncateToWidth(this.layout.truncatePrimary?.({ text, maxWidth, columnWidth, item, isSelected }) ?? text, maxWidth, "");
    }
    #column() {
        const least = this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? 32;
        const most = this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? 32;
        const widest = Math.max(0, ...this.shown.map((item) => width(item.label || item.value) + 2));
        return Math.max(1, Math.min(least, most), Math.min(widest, Math.max(least, most)));
    }
    render(columns) {
        if (this.shown.length === 0) return [this.theme.noMatch("  No matching commands")];
        const [start, end] = visibleRange(this.selected, this.shown.length, this.maxVisible);
        const column = Math.max(1, Math.min(this.#column(), columns - 6));
        const lines = this.shown.slice(start, end).map((item, index) => {
            const chosen = start + index === this.selected;
            const note = columns > 40 && item.description?.replace(/[\r\n]+/g, " ").trim();
            if (note) {
                const label = this.#label(item, chosen, Math.max(1, column - 2), column);
                const gap = " ".repeat(Math.max(1, column - width(label)));
                const room = columns - width(label) - gap.length - 4;
                if (room > 10) {
                    const detail = truncateToWidth(note, room, "");
                    return chosen ? this.theme.selectedText(`→ ${label}${gap}${detail}`) : `  ${label}${this.theme.description(gap + detail)}`;
                }
            }
            const label = this.#label(item, chosen, columns - 4, columns - 4);
            return chosen ? this.theme.selectedText(`→ ${label}`) : `  ${label}`;
        });
        if (this.shown.length > this.maxVisible) lines.push(this.theme.scrollInfo(truncateToWidth(`  (${this.selected + 1}/${this.shown.length})`, columns - 2, "")));
        return lines;
    }
    handleInput(data) {
        const count = this.shown.length;
        const page = selectPage(data, this.selected, count, this.maxVisible);
        const move = (index) => { if (count) { this.selected = index; this.onSelectionChange?.(this.shown[index]); } };
        if (keybindings.matches(data, "tui.select.up")) move((this.selected - 1 + count) % count);
        else if (keybindings.matches(data, "tui.select.down")) move((this.selected + 1) % count);
        else if (page !== undefined) { if (page !== this.selected) move(page); }
        else if (keybindings.matches(data, "tui.select.confirm")) { if (count) this.onSelect?.(this.shown[this.selected]); }
        else if (keybindings.matches(data, "tui.select.cancel")) this.onCancel?.();
    }
}
class SettingsList {
    selected = 0;
    #submenu;
    constructor(items, maxVisible, listTheme, onChange, onCancel, { enableSearch = false } = {}) {
        Object.assign(this, { items, shown: items, maxVisible, theme: listTheme, onChange, onCancel });
        if (enableSearch) this.search = new Input();
    }
    updateValue(id, value) { const item = this.items.find((entry) => entry.id === id); if (item) item.currentValue = value; }
    selectItem(id) { const index = this.shown.findIndex((item) => item.id === id); if (index !== -1) this.selected = index; }
    invalidate() { this.#submenu?.invalidate?.(); }
    render(columns) {
        if (this.#submenu) return this.#submenu.render(columns);
        const lines = this.search ? [...this.search.render(columns), ""] : [];
        const keys = `${[...keybindings.getKeys("tui.select.confirm"), "space"].join("/")} to change · ${keybindings.getKeys("tui.select.cancel").join("/")} to cancel`;
        const hint = ["", truncateToWidth(this.theme.hint(this.search ? `  Type to search · ${keys}` : `  ${keys}`), columns)];
        if (this.items.length === 0) return [...lines, this.theme.hint("  No settings available"), ...(this.search ? hint : [])];
        if (this.shown.length === 0) return [...lines, truncateToWidth(this.theme.hint("  No matching settings"), columns), ...hint];
        const [start, end] = visibleRange(this.selected, this.shown.length, this.maxVisible);
        const label = Math.min(36, Math.max(...this.items.map((item) => width(item.label))));
        lines.push(...this.shown.slice(start, end).map((item, index) => {
            const chosen = start + index === this.selected;
            const cursor = chosen ? this.theme.cursor : "  ";
            const name = item.label + " ".repeat(Math.max(0, label - width(item.label)));
            const value = truncateToWidth(item.currentValue, columns - width(cursor) - label - 4, "");
            return truncateToWidth(`${cursor}${this.theme.label(name, chosen)}  ${this.theme.value(value, chosen)}`, columns);
        }));
        if (this.shown.length > this.maxVisible) lines.push(this.theme.hint(truncateToWidth(`  (${this.selected + 1}/${this.shown.length})`, columns - 2, "")));
        const note = this.shown[this.selected]?.description;
        if (note) lines.push("", ...wrapTextWithAnsi(note, columns - 4).map((line) => this.theme.description(`  ${line}`)));
        return [...lines, ...hint];
    }
    handleInput(data) {
        if (this.#submenu) return this.#submenu.handleInput?.(data);
        const count = this.shown.length;
        const page = selectPage(data, this.selected, count, this.maxVisible);
        if (keybindings.matches(data, "tui.select.up")) { if (count) this.selected = (this.selected - 1 + count) % count; }
        else if (keybindings.matches(data, "tui.select.down")) { if (count) this.selected = (this.selected + 1) % count; }
        else if (page !== undefined) { if (count) this.selected = page; }
        else if (keybindings.matches(data, "tui.select.confirm") || data === " " && !this.search?.getValue()) this.#activate();
        else if (keybindings.matches(data, "tui.select.cancel")) this.onCancel();
        else if (this.search) {
            const before = this.search.getValue();
            this.search.handleInput(data);
            const query = this.search.getValue();
            if (query !== before) { this.shown = fuzzyFilter(this.items, query, (item) => item.label); this.selected = 0; }
        }
    }
    #activate() {
        const item = this.shown[this.selected];
        const change = (value) => { item.currentValue = value; this.onChange(item.id, value); };
        if (item?.submenu) {
            const opened = this.selected;
            this.#submenu = item.submenu(item.currentValue, (value, options) => {
                if (value !== undefined) change(value);
                this.#submenu = undefined;
                this.selected = opened;
                if (options?.navigateTo) { this.selectItem(options.navigateTo); this.#activate(); }
            });
        } else if (item?.values?.length) change(item.values[(item.values.indexOf(item.currentValue) + 1) % item.values.length]);
    }
}
/** One line of text, edited as the prompt is. */
class Input {
    focused = false;
    #id = host("editor.open");
    #state = { text: "", before: "" };
    constructor({ prompt = "> ", placeholder = "", placeholderStyle = (text) => text } = {}) { Object.assign(this, { prompt, placeholder, placeholderStyle }); }
    #tell(method, args) { this.#state = host(`editor.${method}`, { editor: this.#id, rows: 1, ...args }); }
    getValue() { return this.#state.text; }
    setValue(text) { this.#tell("text", { text }); }
    invalidate() {}
    render(columns) {
        const room = columns - width(this.prompt);
        if (room > 0 && !this.#state.text && this.placeholder) {
            const [first, ...rest] = truncateToWidth(this.placeholder, room, "");
            const shown = renderFakeCursor(this.placeholderStyle(first ?? " ")) + this.placeholderStyle(rest.join(""));
            return [this.prompt + shown + " ".repeat(Math.max(0, room - width(shown)))];
        }
        return host("editor.line", { editor: this.#id, width: columns, prompt: this.prompt });
    }
    handleInput(data) {
        const pasted = /^\u001b\[200~([^]*?)(?:\u001b\[201~)?$/.exec(data);
        if (pasted) this.#tell("paste", { text: pasted[1].replace(/[\r\n]/g, "").replace(/\t/g, "    ") });
        else if (keybindings.matches(data, "tui.select.cancel")) this.onEscape?.();
        else if (keybindings.matches(data, "tui.input.submit") || data === "\n") this.onSubmit?.(this.getValue());
        else if (!["up", "down", "pageUp", "pageDown", "tab", "alt+enter", "shift+enter"].includes(parseKey(data))) this.#tell("input", { data, sends: false });
    }
}
/** The editor of the prompt for an extension's own component, without suggestions. */
class Editor {
    focused = false;
    disableSubmit = false;
    #id = host("editor.open");
    #state = { text: "", before: "" };
    constructor(owner, colors, options = {}) {
        this.tui = owner;
        this.theme = colors;
        this.borderColor = colors.borderColor;
        this.paddingX = options.paddingX ?? 0;
    }
    #tell(method, args) {
        const { sent, ...state } = host(`editor.${method}`, { editor: this.#id, rows: host("size").rows, ...args });
        const changed = state.text !== this.#state.text;
        this.#state = state;
        if (changed) this.onChange?.(state.text);
        if (sent != null) this.onSubmit?.(sent.trim());
        this.tui.requestRender();
    }
    handleInput(data) { this.#tell("input", { data, sends: !this.disableSubmit }); }
    getText() { return this.#state.text; }
    getExpandedText() { return this.#state.text; }
    getLines() { return this.#state.text.split("\n"); }
    getCursor() { const lines = this.#state.before.split("\n"); return { line: lines.length - 1, col: lines.at(-1).length }; }
    setText(text) { this.#tell("text", { text }); }
    insertTextAtCursor(text) { if (text) this.#tell("paste", { text }); }
    addToHistory(text) { host("editor.history", { editor: this.#id, text }); }
    getPaddingX() { return this.paddingX; }
    setPaddingX(padding) { this.paddingX = Math.max(0, Math.floor(padding)); this.tui.requestRender(); }
    getAutocompleteMaxVisible() { return 5; }
    setAutocompleteMaxVisible() {}
    setAutocompleteProvider() {}
    isShowingAutocomplete() { return false; }
    invalidate() {}
    render(columns) {
        const plain = (row) => this.borderColor(row.replaceAll(/\u001b\[\d+m/g, ""));
        const rows = host("editor.render", { editor: this.#id, width: columns, padding: this.paddingX, rows: host("size").rows });
        return [plain(rows[0]), ...rows.slice(1, -1), plain(rows.at(-1))];
    }
}
const fuzzyMatch = (query, text) => host("text.fuzzy", { query, text });
const fuzzyFilter = (items, query, get) => (query.trim() ? items.map((item) => ({ item, match: fuzzyMatch(query, get(item)) })).filter(({ match }) => match.matches).sort((left, right) => left.match.score - right.match.score).map(({ item }) => item) : items);
const renderFakeCursor = (text) => `\u001b[7m${text}\u001b[27m`;
const parseKey = (data) => host("key.parse", { data });
const matchesKey = (data, key) => host("key.matches", { data, key });
const decodePrintableKey = (data) => { const key = /^\u001b\[(\d+)(?:;1?(?::1)?)?u$/.exec(data); return key ? String.fromCodePoint(Number(key[1])) : undefined; };
const isKeyRelease = (data) => /^\u001b\[[\d;:]*:3[u~A-Z]$/.test(data);
const Key = { escape: "escape", esc: "esc", enter: "enter", return: "return", tab: "tab", space: "space", backspace: "backspace", delete: "delete", insert: "insert", clear: "clear",
    home: "home", end: "end", pageUp: "pageUp", pageDown: "pageDown", up: "up", down: "down", left: "left", right: "right",
    ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`f${index + 1}`, `f${index + 1}`])),
    backtick: "`", hyphen: "-", equals: "=", leftbracket: "[", rightbracket: "]", backslash: "\\", semicolon: ";", quote: "'", comma: ",", period: ".", slash: "/",
    exclamation: "!", at: "@", hash: "#", dollar: "$", percent: "%", caret: "^", ampersand: "&", asterisk: "*", leftparen: "(", rightparen: ")", underscore: "_", plus: "+",
    pipe: "|", tilde: "~", leftbrace: "{", rightbrace: "}", colon: ":", lessthan: "<", greaterthan: ">", question: "?",
    ...Object.fromEntries([["ctrl", "ctrl"], ["shift", "shift"], ["alt", "alt"], ["super", "super"], ["ctrlShift", "ctrl+shift"], ["shiftCtrl", "shift+ctrl"], ["ctrlAlt", "ctrl+alt"], ["altCtrl", "alt+ctrl"],
        ["shiftAlt", "shift+alt"], ["altShift", "alt+shift"], ["ctrlSuper", "ctrl+super"], ["superCtrl", "super+ctrl"], ["shiftSuper", "shift+super"], ["superShift", "super+shift"], ["altSuper", "alt+super"],
        ["superAlt", "super+alt"], ["ctrlShiftAlt", "ctrl+shift+alt"], ["ctrlShiftSuper", "ctrl+shift+super"]].map(([name, prefix]) => [name, (key) => `${prefix}+${key}`])) };

const getMarkdownTheme = () => Object.fromEntries([["heading", "mdHeading"], ["link", "mdLink"], ["linkUrl", "mdLinkUrl"], ["code", "mdCode"], ["codeBlock", "mdCodeBlock"], ["codeBlockBorder", "mdCodeBlockBorder"], ["quote", "mdQuote"],
    ["quoteBorder", "mdQuoteBorder"], ["hr", "mdHr"], ["listBullet", "mdListBullet"]].map(([name, color]) => [name, (text) => theme.fg(color, text)]).concat(["bold", "italic", "underline", "strikethrough"].map((name) => [name, (text) => theme[name](text)]), [["highlightCode", (code, language) => host("text.highlight", { code, language })]]));
const getSelectListTheme = () => ({ selectedPrefix: (text) => theme.fg("accent", text), selectedText: (text) => theme.fg("accent", text), description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("muted", text), noMatch: (text) => theme.fg("muted", text) });
const getSettingsListTheme = () => ({ label: (text, selected) => (selected ? theme.fg("accent", text) : text), value: (text, selected) => theme.fg(selected ? "accent" : "muted", text),
    description: (text) => theme.fg("dim", text), cursor: theme.fg("accent", "→ "), hint: (text) => theme.fg("dim", text) });
class BorderedLoader extends Container {
    #controller = new pi.AbortController();
    constructor(owner, colors, message) {
        super();
        this.message = message;
        this.at = 0;
        this.timer = setInterval(() => { this.at++; owner.requestRender(); }, 80);
        this.border = new DynamicBorder((text) => colors.fg("border", text));
    }
    get signal() { return this.#controller.signal; }
    render(columns) {
        const frame = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[this.at % 10];
        return [...this.border.render(columns), "", ...new Text(`${theme.fg("accent", frame)} ${theme.fg("muted", this.message)}`, 1, 0).render(columns), "",
            ...new Text(RENDER_OPTIONS.keyHint("tui.select.cancel", "cancel"), 1, 0).render(columns), "", ...this.border.render(columns)];
    }
    handleInput(data) { if (keybindings.matches(data, "tui.select.cancel")) { this.#controller.abort(); this.onAbort?.(); } }
    dispose() { clearInterval(this.timer); }
}

const about = host("about");
/** What `create<Name>ToolDefinition` makes. `create<Name>Tool` leaves out what the system prompt says about the tool, except for bash. */
const builtinDefinition = (name) => (directory, options = {}) => ({ ...host("tools.definition", { name }), label: name, async execute(id, args, signal, onUpdate) {
    signal?.throwIfAborted?.();
    if (name === "bash") return runBash(directory, options, args, signal, onUpdate);
    return host("tools.run", { name, args, cwd: directory });
} });
const builtinTool = (name) => (directory, options) => {
    const { promptSnippet, promptGuidelines, ...tool } = builtinDefinition(name)(directory, options);
    return name === "bash" ? { ...tool, promptSnippet, promptGuidelines } : tool;
};
async function runBash(directory, { spawnHook, operations: own, commandPrefix }, args, signal, onUpdate) {
    const command = commandPrefix ? `${commandPrefix}\n${args.command}` : args.command;
    const spawn = spawnHook ? spawnHook({ command, cwd: directory, env: { ...process.env } }) : { command, cwd: directory, env: undefined };
    let output = "";
    const decoder = new TextDecoder();
    onUpdate?.({ content: [], details: undefined });
    const show = (data) => { output += typeof data === "string" ? data : decoder.decode(data, { stream: true }); onUpdate?.(host("bash.result", { output })); };
    const started = performance.now();
    let result;
    try {
        result = await (own ?? localOperations).exec(spawn.command, spawn.cwd, { onData: show, signal, timeout: args.timeout, env: spawn.env });
    } catch (error) {
        const timeout = /^timeout:(.*)$/.exec(messageOf(error));
        const status = messageOf(error) === "aborted" ? "Command aborted" : timeout ? `Command timed out after ${timeout[1]} seconds` : undefined;
        if (!status) throw error;
        const { text } = host("text.tail", { text: output });
        throw new Error(text ? `${text}\n\n${status}` : status);
    }
    return host("bash.result", { output, code: result.exitCode ?? 0, ms: Math.round(performance.now() - started) });
}
const localOperations = { async exec(command, directory, { onData, signal, timeout, env }) {
    const result = pi.runProgram(host("shell"), ["-c", command], { cwd: directory, env, signal, timeout: timeout ? timeout * 1000 : undefined });
    if (result.error) throw new Error(result.error);
    if (result.killed) throw new Error(signal?.aborted ? "aborted" : `timeout:${timeout}`);
    const all = result.stdout + result.stderr;
    if (all) onData(Buffer.from(all));
    return { exitCode: result.code };
} };
const isToolCallEventType = (name, event) => event.toolName === name;
const isResult = (name) => (event) => event.toolName === name;
const contentText = (content) => (typeof content === "string" ? content : content.filter(({ type }) => type === "text").map(({ text }) => text).join(""));
const formatReadLineRange = (offset, limit) => {
    const number = (value) => { const given = typeof value === "string" && value.trim() !== "" ? Number(value) : value; return Number.isFinite(given) ? given : undefined; };
    if (offset == null && limit == null) return "";
    const start = offset == null ? 1 : number(offset);
    const count = limit == null ? undefined : number(limit);
    if (start === undefined || (limit != null && count === undefined)) return "";
    const end = count === undefined ? 0 : start + count - 1;
    return `:${start}${end ? `-${end}` : ""}`;
};
const systemMessages = (messages) => messages.filter(({ role }) => role === "system");
const getCurrentTools = (messages) => {
    const tools = new Map();
    for (const { toolsAdded, toolsRemoved } of systemMessages(messages)) {
        for (const { name } of toolsRemoved ?? []) tools.delete(name);
        for (const tool of toolsAdded ?? []) tools.set(tool.name, tool);
    }
    return [...tools.values()];
};
/** The system message that all those of a transcript add up to. */
const getCurrentSystemMessage = (messages) => {
    const given = systemMessages(messages);
    const sections = new Map();
    for (const [name, value] of given.flatMap((message) => Object.entries(message.sections ?? {}))) {
        if (value === null) sections.delete(name); else sections.set(name, value);
    }
    const tools = getCurrentTools(messages);
    if (given.length === 0) return undefined;
    return { role: "system", content: given.map(({ content }) => contentText(content)).filter((text) => text !== "").join("\n\n"),
        ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}), ...(tools.length > 0 ? { toolsAdded: tools } : {}), timestamp: given[0].timestamp };
};
const getSystemMessageText = ({ content, sections }) => [contentText(content), ...Object.values(sections ?? {}).filter((text) => text !== null)].filter((text) => text !== "").join("\n\n");
const agentModule = {
    formatReadLineRange,
    defineTool: (tool) => tool, CONFIG_DIR_NAME: ".pi", APP_NAME: "pi", VERSION: about.version, getAgentDir: () => host("agentDir"), getPackageDir: () => about.package,
    getDocsPath: () => path.join(about.package, "docs"), getExamplesPath: () => path.join(about.package, "examples"), getReadmePath: () => path.join(about.package, "README.md"),
    isToolCallEventType, isBashToolResult: isResult("bash"), isPowerShellToolResult: isResult("powershell"), isReadToolResult: isResult("read"), isEditToolResult: isResult("edit"),
    isWriteToolResult: isResult("write"), isGrepToolResult: isResult("grep"), isFindToolResult: isResult("find"), isLsToolResult: isResult("ls"),
    parseFrontmatter: (text) => host("frontmatter", { text }), stripFrontmatter: (text) => host("frontmatter", { text }).body,
    convertToLlm: (messages) => host("messages.toLlm", { messages }), serializeConversation: (messages) => host("messages.serialize", { messages }),
    withFileMutationQueue: (file, change) => { void file; return change(); }, DEFAULT_MAX_LINES: 2000, DEFAULT_MAX_BYTES: 50 * 1024,
    truncateHead: (text, options) => host("text.head", { text, ...options }), truncateTail: (text, options) => host("text.tail", { text, ...options }).truncation,
    truncateLine: (line, limit = 500) => (line.length <= limit ? { text: line, wasTruncated: false } : { text: `${line.slice(0, limit)}... [truncated]`, wasTruncated: true }),
    formatSize: (bytes) => (bytes < 1024 ? `${bytes}B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`),
    getMarkdownTheme, getSelectListTheme, getSettingsListTheme, DynamicBorder, BorderedLoader, Theme, theme, initTheme() {},
    keyHint: RENDER_OPTIONS.keyHint, keyText: RENDER_OPTIONS.keyText, rawKeyHint: (key, description) => `${theme.fg("dim", key)}${theme.fg("muted", ` ${description}`)}`,
    highlightCode: (code, language) => host("text.highlight", { code, language }), getLanguageFromPath: (file) => host("text.language", { path: file }), copyToClipboard: async (text) => { host("clipboard", { text }); },
    createBashTool: builtinTool("bash"), createReadTool: builtinTool("read"), createEditTool: builtinTool("edit"), createWriteTool: builtinTool("write"), createGrepTool: builtinTool("grep"),
    createFindTool: builtinTool("find"), createLsTool: builtinTool("ls"), createBashToolDefinition: builtinDefinition("bash"), createReadToolDefinition: builtinDefinition("read"),
    createEditToolDefinition: builtinDefinition("edit"), createWriteToolDefinition: builtinDefinition("write"), createGrepToolDefinition: builtinDefinition("grep"), createFindToolDefinition: builtinDefinition("find"),
    createLsToolDefinition: builtinDefinition("ls"), createLocalBashOperations: () => localOperations,
};
const aiModule = { getCurrentTools, getCurrentSystemMessage, getSystemMessageText, getCurrentSystemPrompt: (messages) => { const message = getCurrentSystemMessage(messages); return message ? getSystemMessageText(message) : ""; },
    collapseSystemMessages: ({ messages }) => { const head = getCurrentSystemMessage(messages); const rest = messages.filter(({ role }) => role !== "system"); return { messages: head ? [head, ...rest] : rest }; },
    Type, StringEnum, uuidv7: () => host("uuidv7"), complete: async (...args) => complete(...args), completeSimple: async (...args) => complete(...args),
    getModel: (provider, id) => modelRegistry.find(provider, id), getModels: (provider) => modelRegistry.getAll().filter((model) => model.provider === provider),
    getProviders: () => [...new Set(modelRegistry.getAll().map((model) => model.provider))], contentText,
    isContextOverflow: (message) => host("models.overflow", { message }), calculateCost: (model, usage) => { const cost = usage.cost;
        for (const name of ["input", "output", "cacheRead", "cacheWrite"]) cost[name] = (model.cost[name] / 1000000) * usage[name];
        cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite; return cost; } };
const levels = (model) => host("models.levels", { model });
const modelsModule = { clampThinkingLevel: (model, level) => host("models.clamp", { model, level }), getSupportedThinkingLevels: levels, supportsXhigh: (model) => levels(model).includes("xhigh"),
    modelsAreEqual: (left, right) => !!left && !!right && left.id === right.id && left.provider === right.provider };
const tuiModule = { Text, Editor, renderFakeCursor, TruncatedText, Spacer, Container, Box, Markdown, SelectList, SettingsList, Input, Key, matchesKey, parseKey, isKeyRelease, isKeyRepeat: (data) => /^\u001b\[[\d;:]*:2[u~A-Z]$/.test(data), decodePrintableKey, decodeKittyPrintable: decodePrintableKey,
    visibleWidth: width, truncateToWidth, wrapTextWithAnsi, CURSOR_MARKER: "\u001b_pi:c\u0007", isFocusable: (component) => component !== null && "focused" in component,
    getKeybindings: () => keybindings, fuzzyMatch, hyperlink: (text, url) => `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\`,
    fuzzyFilter, indexedColor, rgbColor, oklchColor, okhslColor, parseColor, colorToRgb, colorToOklch, colorToOkhsl, colorToHex, mixColors, foregroundAnsi, backgroundAnsi, styleText, styleTextWithAnsi,
    getTerminalColorMode: () => theme.getColorMode() };
// What Pi exports and this port does not have: importing it is fine, and using it says so.
const absent = {
    "pi-coding-agent": "AgentSession AgentSessionRuntime ArminComponent AssistantMessageComponent BashExecutionComponent BranchSummaryMessageComponent CURRENT_SESSION_VERSION CompactionSummaryMessageComponent CredentialSynchronizationError CustomEditor CustomMessageComponent DEFAULT_COMPACTION_SETTINGS DefaultPackageManager DefaultResourceLoader ExtensionEditorComponent ExtensionInputComponent ExtensionRunner ExtensionSelectorComponent FooterComponent InteractiveMode LoginDialogComponent ModelRegistry ModelRuntime ModelSelectorComponent OAuthSelectorComponent ProjectTrustStore RpcClient SHELL_COMMAND_ENV_VAR SessionManager SessionSelectorComponent SettingsManager SettingsSelectorComponent ShowImagesSelectorComponent SkillInvocationMessageComponent ThemeSelectorComponent ThinkingSelectorComponent ToolExecutionComponent TreeSelectorComponent UserMessageComponent UserMessageSelectorComponent VIRTUAL_MODEL_STATE_ENTRY buildContextEntries buildSessionContext buildSessionProjection calculateContextTokens collectEntriesForBranchSummary compact convertToPng createAgentSession createAgentSessionFromServices createAgentSessionRuntime createAgentSessionServices createCodemodeExtension createCodingTools createEventBus createExtensionRuntime createLocalPowerShellOperations createMcpExtension createPowerShellTool createPowerShellToolDefinition createReadOnlyTools createSyntheticSourceInfo createToolSearchExtension detectSupportedImageMimeTypeFromFile discoverAndLoadExtensions estimateTokens findCutPoint findTurnStartIndex formatDimensionNote formatSkillsForPrompt generateBranchSummary generateDiffString generateSummary generateSummaryWithUsage generateUnifiedPatch getLastAssistantUsage getLatestCompactionEntry getPowerShellConfig getShellConfig hasTrustRequiringProjectResources loadProjectContextFiles loadSkills loadSkillsFromDir main migrateSessionEntries parseArgs parseSessionEntries parseSkillBlock prepareBranchEntries readStoredCredential renderDiff resizeImage resolveCliModel resolveModelScopeWithDiagnostics runPrintMode runRpcMode sessionEntryToContextMessages shouldCompact truncateToVisualLines wrapRegisteredTool wrapRegisteredTools",
    "pi-tui": "CancellableLoader CombinedAutocompleteProvider HStack Image KeybindingsManager Loader Marked MouseRegion ProcessTerminal ScrollView StdinBuffer TUI_KEYBINDINGS TuiAltScreen TuiMainScreen VStack allocateImageId calculateImageRows compositeTuiLine deleteAllKittyImages deleteKittyImage detectCapabilities encodeITerm2 encodeKitty formatProgramResume formatProgramResumeClear formatProgramStatus getCapabilities getCellDimensions getGifDimensions getImageDimensions getJpegDimensions getNativeClipboard getOsc8LinkAtColumn getPngDimensions getSelectPageIndex getWebpDimensions imageFallback isAppleTerminalSession isKittyProtocolActive isViewportTUI oklabToOkhslLightness parseTerminalColorSchemeReport renderImage renderLatex replaceControlCharacters resetCapabilitiesCache setCapabilities setCapabilityOverrides setCellDimensions setImageTranscoder setKeybindings setKittyProtocolActive sliceByColumn stripTerminalSequences takeProgramResumeToken",
    "pi-ai": "AI_TELEMETRY_SCHEMA AssistantMessageEventStream CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY CACHE_WARMING_MAX_AGE_MS CACHE_WARMING_MAX_IDLE_AGE_MS CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS DEFAULT_MAX_AGENT_RETRY_DELAY_MS EventStream InMemoryCredentialStore InMemoryModelsStore ModelsError PI_AI_VERSION PI_ATTRIBUTION StreamingJsonParser ToolCallArgumentsStream appendAssistantMessageDiagnostic cleanupSessionResources createAssistantMessageDiagnostic createAssistantMessageEventStream createFauxCore createInitialSystemMessage createModels createProvider declarationsEqual defaultProviderAuthContext envApiKeyAuth evaluateCacheWarming extractDiagnosticError fauxAssistantMessage fauxProvider fauxText fauxThinking fauxToolCall formatThrownValue formatUserAgent getAttributionHeaders getCacheWarmingDelayMs getCacheWarmingRequestOptions getClientName getClientVersion getDeclaredTools getIdentityHeaders getInitialSystemMessage getModelType getOpenCodeSessionHeaders getOverflowPatterns getPromptCacheTtlMs getToolStateChanges hasApi hasNonAdditiveToolChanges hasToolRedefinitions isCacheWarmingReplayable isModelType isRecoverableLength isRetryableAssistantError lazyApi lazyOAuth lazyStream mergeClientIdentity mergeHeaders normalizeContext parseJsonWithRepair parseStreamingJson parseToolCallArguments registerSessionResourceCleanup renderSystemMessageUpdate repairJson resolveTranscript resolveTranscriptTools retryAssistantCall retryDelayMs toToolDeclaration validateToolArguments validateToolCall withClientIdentity withoutInitialSystemMessage",
    "pi-ai/compat": "ANTHROPIC_API_KEY_ENV ANTHROPIC_AUTH_TOKEN_ENV ANTHROPIC_FEDERATION_RULE_ID_ENV ANTHROPIC_IDENTITY_TOKEN_FILE_ENV ANTHROPIC_OAUTH_TOKEN_ENV ANTHROPIC_ORGANIZATION_ID_ENV ANTHROPIC_SERVICE_ACCOUNT_ID_ENV ANTHROPIC_WORKSPACE_ID_ENV anthropicMessagesApi azureOpenAIResponsesApi bedrockConverseStreamApi findEnvKeys generateChatImagesOpenRouter generateImages generateImagesOpenRouter getApiProvider getApiProviders getClassifierApiProvider getEnvApiKey getImageModel getImageModels getImageProviders getImagesApiProvider googleGenerativeAIApi googleInteractionsApi googleVertexApi mistralConversationsApi openAICodexResponsesApi openAICompletionsApi openAIResponsesApi piMessagesApi registerApiProvider registerBuiltInApiProviders registerBuiltInClassifierApiProviders registerBuiltInImagesApiProviders registerClassifierApiProvider registerFauxProvider registerImagesApiProvider resetApiProviders setBedrockProviderLoader setBedrockProviderModule stream streamAnthropic streamAzureOpenAIResponses streamGoogle streamGoogleVertex streamMistral streamOpenAICodexResponses streamOpenAICompletions streamOpenAIResponses streamSimple streamSimpleAnthropic streamSimpleAzureOpenAIResponses streamSimpleGoogle streamSimpleGoogleVertex streamSimpleMistral streamSimpleOpenAICodexResponses streamSimpleOpenAICompletions streamSimpleOpenAIResponses unregisterApiProviders",
    "pi-agent-core": "Agent DEFAULT_AGENT_IDENTITY agentLoop agentLoopContinue runAgentLoop runAgentLoopContinue runToolCall setDefaultStreamFn streamProxy",
};
function withAbsent(module, exports) {
    const all = { ...exports };
    for (const name of `${absent[module] ?? ""} ${module === "pi-ai/compat" ? absent["pi-ai"] : ""}`.split(" ")) {
        if (name === "" || name in all) continue;
        all[name] = function () { throw new Error(`${name} of @earendil-works/${module} is not available to extensions in this port of Pi`); };
    }
    return all;
}
const typebox = { Type, ...Type, default: Type };
for (const scope of ["@earendil-works", "@mariozechner"]) {
    for (const [name, exports] of Object.entries({ "pi-coding-agent": agentModule, "pi-ai": { ...aiModule, ...modelsModule }, "pi-ai/compat": { ...aiModule, ...modelsModule }, "pi-ai/models": modelsModule, "pi-tui": tuiModule, "pi-agent-core": {} }))
        modules.set(`${scope}/${name}`, withAbsent(name, exports));
}
modules.set("typebox", typebox);
modules.set("@sinclair/typebox", typebox);

const key = Symbol.for("pi.module");
Object.defineProperty(globalThis, key, { value: (name) => modules.get(name) });
return {
    /** The source of a module that hands out what `modules` holds, or nothing for an unknown one. */
    moduleSource(name) {
        const exports = modules.get(name.replace(/^node:/, ""));
        if (!exports) return undefined;
        const names = Object.keys(exports).filter((entry) => entry !== "default" && /^[A-Za-z_$][\w$]*$/.test(entry) && !["process"].includes(entry));
        const lookup = `globalThis[Symbol.for("pi.module")](${JSON.stringify(name.replace(/^node:/, ""))})`;
        return `const own = ${lookup};\nexport default own;\n${names.map((entry) => `const own_${entry} = own.${entry}; export { own_${entry} as ${entry} };`).join("\n")}`;
    },
    load,
    call: async (method, args) => { shown.asked = false; return methods[method](args); },
    /** Waits for the next timer, or for the user to end the run, and says whether there is something to wait for. */
    wait() {
        const ms = pi.due() ?? (run && !run.signal.aborted && host("listens") ? 1000 : undefined);
        if (ms === undefined) return false;
        if (host("wait", { ms }) === false) run?.controller.abort();
        pi.tick();
        return true;
    },
};
})()
