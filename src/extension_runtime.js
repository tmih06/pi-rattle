// What Pi's extensions see: its extension API, the parts of Node they use and the modules they import.
// QuickJS runs it before the first extension; `native(method, json)` asks the program.
(() => {
"use strict";
const native = globalThis.native;
delete globalThis.native;
const NONE = { value: null };

function host(method, args) {
    const reply = native(method, JSON.stringify(args ?? null)) ?? NONE;
    if (reply.error === undefined) return reply.value ?? undefined;
    const error = new Error(reply.error);
    if (reply.code) error.code = reply.code;
    throw error;
}
const later = (method, args) => new Promise((resolve) => resolve(host(method, args)));
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

// ---- Timers, events and signals

const timers = new Map();
let timerId = 0;
function schedule(fn, delay, args, every) {
    const id = ++timerId;
    const wait = Math.max(1, Number(delay) || 0);
    const timer = { id, fn, args, at: performance.now() + wait, every: every ? wait : 0, referenced: true };
    timers.set(id, timer);
    if (announced === undefined || timer.at < announced) announce();
    const handle = { ref() { timer.referenced = true; return handle; }, unref() { timer.referenced = false; return handle; },
        hasRef: () => timer.referenced, refresh() { timer.at = performance.now() + wait; return handle; }, close() { timers.delete(id); },
        [Symbol.toPrimitive]: () => id };
    return handle;
}
/** Tells the program when it has to call for the next timer. */
let announced;
function announce() {
    const next = Math.min(...[...timers.values()].map(({ at }) => at));
    announced = next === Infinity ? undefined : next;
    host("timers", { ms: announced && Math.max(0, Math.ceil(announced - performance.now())) });
}
const cancel = (handle) => { if (handle !== undefined && handle !== null) timers.delete(Number(handle)); };
const setTimeout = (fn, delay, ...args) => schedule(fn, delay, args, false);
const setInterval = (fn, delay, ...args) => schedule(fn, delay, args, true);
const setImmediate = (fn, ...args) => schedule(fn, 0, args, false);

class Event { constructor(type) { this.type = type; } }
class EventTarget {
    #listeners = new Map();
    addEventListener(type, listener, options) {
        const list = this.#listeners.get(type) ?? [];
        if (list.some((entry) => entry.listener === listener)) return;
        list.push({ listener, once: typeof options === "object" && options?.once === true });
        this.#listeners.set(type, list);
    }
    removeEventListener(type, listener) {
        this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((entry) => entry.listener !== listener));
    }
    dispatchEvent(event) {
        event.target = this;
        for (const { listener, once } of [...(this.#listeners.get(event.type) ?? [])]) {
            if (once) this.removeEventListener(event.type, listener);
            if (typeof listener === "function") listener.call(this, event);
            else listener.handleEvent(event);
        }
        return true;
    }
}
class AbortError extends Error { constructor(message = "This operation was aborted") { super(message); this.name = "AbortError"; this.code = 20; } }
class AbortSignal extends EventTarget {
    aborted = false;
    reason = undefined;
    onabort = null;
    throwIfAborted() { if (this.aborted) throw this.reason; }
    static abort(reason) { const signal = new AbortSignal(); abortSignal(signal, reason); return signal; }
    static timeout(delay) { const signal = new AbortSignal(); setTimeout(() => abortSignal(signal, new AbortError()), delay).unref(); return signal; }
    static any(signals) {
        const signal = new AbortSignal();
        for (const source of signals) {
            if (source.aborted) { abortSignal(signal, source.reason); break; }
            source.addEventListener("abort", () => abortSignal(signal, source.reason), { once: true });
        }
        return signal;
    }
}
function abortSignal(signal, reason) {
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason = reason ?? new AbortError();
    const event = new Event("abort");
    signal.onabort?.(event);
    signal.dispatchEvent(event);
}
class AbortController {
    signal = new AbortSignal();
    abort(reason) { abortSignal(this.signal, reason); }
}
class EventEmitter {
    #handlers = new Map();
    on(name, handler) { this.#handlers.set(name, [...(this.#handlers.get(name) ?? []), handler]); return this; }
    addListener(name, handler) { return this.on(name, handler); }
    once(name, handler) {
        const once = (...args) => { this.off(name, once); handler.apply(this, args); };
        once.listener = handler;
        return this.on(name, once);
    }
    off(name, handler) {
        const list = this.#handlers.get(name) ?? [];
        const index = list.findLastIndex((entry) => entry === handler || entry.listener === handler);
        if (index >= 0) this.#handlers.set(name, list.filter((_, at) => at !== index));
        return this;
    }
    removeListener(name, handler) { return this.off(name, handler); }
    removeAllListeners(name) { if (name === undefined) this.#handlers.clear(); else this.#handlers.delete(name); return this; }
    emit(name, ...args) {
        const list = this.#handlers.get(name) ?? [];
        if (name === "error" && list.length === 0) throw args[0];
        for (const handler of list) handler.apply(this, args);
        return list.length > 0;
    }
    listeners(name) { return [...(this.#handlers.get(name) ?? [])]; }
    listenerCount(name) { return (this.#handlers.get(name) ?? []).length; }
    setMaxListeners() { return this; }
}

// ---- Bytes and text

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function toBase64(bytes) {
    let text = "";
    for (let at = 0; at < bytes.length; at += 3) {
        const group = (bytes[at] << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
        text += ALPHABET[group >> 18] + ALPHABET[(group >> 12) & 63]
            + (at + 1 < bytes.length ? ALPHABET[(group >> 6) & 63] : "=") + (at + 2 < bytes.length ? ALPHABET[group & 63] : "=");
    }
    return text;
}
function fromBase64(text) {
    const bytes = [];
    let group = 0;
    let bits = 0;
    for (const char of text) {
        const value = char === "-" ? 62 : char === "_" ? 63 : ALPHABET.indexOf(char);
        if (value < 0) continue;
        group = ((group << 6) | value) & 0xffffff;
        bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((group >> bits) & 255); }
    }
    return Uint8Array.from(bytes);
}
class TextEncoder {
    encoding = "utf-8";
    encode(text = "") {
        const bytes = [];
        for (const char of String(text)) {
            let code = char.codePointAt(0);
            if (code >= 0xd800 && code < 0xe000) code = 0xfffd;
            if (code < 0x80) bytes.push(code);
            else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
            else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
            else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
        }
        return Uint8Array.from(bytes);
    }
}
class TextDecoder {
    encoding = "utf-8";
    #rest = [];
    decode(input, options) {
        const view = input === undefined ? [] : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
        const bytes = this.#rest.length ? [...this.#rest, ...view] : view;
        this.#rest = [];
        const parts = [];
        let text = "";
        for (let at = 0; at < bytes.length;) {
            const lead = bytes[at];
            const count = lead < 0x80 ? 0 : lead >= 0xc2 && lead < 0xe0 ? 1 : lead >= 0xe0 && lead < 0xf0 ? 2 : lead >= 0xf0 && lead < 0xf5 ? 3 : -1;
            let code = count <= 0 ? lead : lead & (0x3f >> count);
            let used = 1;
            while (used <= count && at + used < bytes.length) {
                const next = bytes[at + used];
                const low = used === 1 && lead === 0xe0 ? 0xa0 : used === 1 && lead === 0xf0 ? 0x90 : 0x80;
                const high = used === 1 && lead === 0xed ? 0x9f : used === 1 && lead === 0xf4 ? 0x8f : 0xbf;
                if (next < low || next > high) break;
                code = (code << 6) | (next & 63);
                used++;
            }
            if (count > 0 && used <= count && at + used >= bytes.length && options?.stream) { this.#rest = [...bytes.slice(at)]; break; }
            text += String.fromCodePoint(count < 0 || used <= count ? 0xfffd : code);
            if (text.length > 4096) { parts.push(text); text = ""; }
            at += used;
        }
        return parts.join("") + text;
    }
}
const encodeText = (text) => new TextEncoder().encode(text);
const decodeText = (bytes) => new TextDecoder().decode(bytes);
class Buffer extends Uint8Array {
    static from(value, encoding) {
        if (typeof value === "string") return Buffer.over(
            encoding === "base64" || encoding === "base64url" ? fromBase64(value)
            : encoding === "hex" ? Uint8Array.from(value.match(/../g) ?? [], (pair) => parseInt(pair, 16))
            : encoding === "latin1" || encoding === "binary" || encoding === "ascii" ? Uint8Array.from(value, (char) => char.charCodeAt(0))
            : encodeText(value));
        if (value instanceof ArrayBuffer) return new Buffer(value);
        return Buffer.over(Uint8Array.from(value));
    }
    static over(bytes) { return new Buffer(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
    static alloc(size, fill = 0) { return new Buffer(size).fill(fill); }
    static isBuffer(value) { return value instanceof Buffer; }
    static byteLength(value, encoding) { return typeof value === "string" ? Buffer.from(value, encoding).length : value.byteLength; }
    static concat(list, size) {
        const all = new Buffer(size ?? list.reduce((sum, bytes) => sum + bytes.length, 0));
        let at = 0;
        for (const bytes of list) { all.set(bytes.subarray(0, all.length - at), at); at += bytes.length; }
        return all;
    }
    toString(encoding, start = 0, end = this.length) {
        const bytes = start === 0 && end === this.length ? this : this.subarray(start, end);
        if (encoding === "base64") return toBase64(bytes);
        if (encoding === "base64url") return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        if (encoding === "hex") return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (encoding === "latin1" || encoding === "binary" || encoding === "ascii") return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
        return decodeText(bytes);
    }
    toJSON() { return { type: "Buffer", data: Array.from(this) }; }
    equals(other) { return this.length === other.length && this.every((byte, at) => byte === other[at]); }
}

function structuredClone(value, seen = new Map()) {
    if (typeof value === "function" || typeof value === "symbol") throw new Error(`${String(value)} could not be cloned.`);
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value);
    if (ArrayBuffer.isView(value)) return value.slice();
    const copy = Array.isArray(value) ? [] : value instanceof Map ? new Map() : value instanceof Set ? new Set()
        : value instanceof Error ? new Error(value.message) : {};
    seen.set(value, copy);
    if (value instanceof Map) for (const [key, item] of value) copy.set(structuredClone(key, seen), structuredClone(item, seen));
    else if (value instanceof Set) for (const item of value) copy.add(structuredClone(item, seen));
    else for (const key of Object.keys(value)) copy[key] = structuredClone(value[key], seen);
    return copy;
}

function inspect(value, depth = 0) {
    if (typeof value === "string") return depth ? JSON.stringify(value) : value;
    if (typeof value === "function") return `[Function: ${value.name || "(anonymous)"}]`;
    if (typeof value !== "object" || value === null) return typeof value === "bigint" ? `${value}n` : String(value);
    if (value instanceof Error) return value.stack ? `${value}\n${value.stack}`.trimEnd() : String(value);
    if (depth > 2) return Array.isArray(value) ? "[Array]" : "[Object]";
    if (Array.isArray(value)) return value.length ? `[ ${value.map((item) => inspect(item, depth + 1)).join(", ")} ]` : "[]";
    const fields = Object.keys(value).map((key) => `${/^[\w$]+$/.test(key) ? key : JSON.stringify(key)}: ${inspect(value[key], depth + 1)}`);
    return fields.length ? `{ ${fields.join(", ")} }` : "{}";
}
function format(first, ...rest) {
    if (typeof first !== "string") return [first, ...rest].map((value) => inspect(value)).join(" ");
    const text = first.replace(/%([sdifjoO%])/g, (match, kind) => kind === "%" ? "%" : rest.length === 0 ? match
        : kind === "s" ? String(rest.shift()) : kind === "j" ? JSON.stringify(rest.shift()) : kind === "o" || kind === "O" ? inspect(rest.shift())
        : String(kind === "f" ? parseFloat(rest.shift()) : kind === "i" ? parseInt(rest.shift(), 10) : Number(rest.shift())));
    return [text, ...rest.map((value) => inspect(value))].join(" ");
}
const print = (fd) => (...args) => host("write", { fd, text: `${format(...args)}\n` });
const console = { log: print(1), info: print(1), debug: print(1), error: print(2), warn: print(2), trace: print(2) };

class URLSearchParams {
    #pairs = [];
    constructor(init = "") {
        if (typeof init === "string") {
            for (const pair of init.replace(/^\?/, "").split("&").filter(Boolean)) {
                const [name, ...value] = pair.split("=");
                this.append(decodeURIComponent(name.replace(/\+/g, " ")), decodeURIComponent(value.join("=").replace(/\+/g, " ")));
            }
        } else for (const [name, value] of typeof init[Symbol.iterator] === "function" ? init : Object.entries(init)) this.append(name, value);
    }
    append(name, value) { this.#pairs.push([String(name), String(value)]); }
    set(name, value) { this.delete(name); this.append(name, value); }
    delete(name) { this.#pairs = this.#pairs.filter(([key]) => key !== name); }
    get(name) { return this.#pairs.find(([key]) => key === name)?.[1] ?? null; }
    getAll(name) { return this.#pairs.filter(([key]) => key === name).map(([, value]) => value); }
    has(name) { return this.#pairs.some(([key]) => key === name); }
    [Symbol.iterator]() { return this.#pairs[Symbol.iterator](); }
    toString() {
        const encode = (text) => encodeURIComponent(text).replace(/%20/g, "+").replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
        return this.#pairs.map(([name, value]) => `${encode(name)}=${encode(value)}`).join("&");
    }
}
class URL {
    constructor(text, base) {
        let match = /^([a-z][a-z0-9+.-]*:)(?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?([^:/?#]*)(?::(\d+))?)?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(String(text));
        if (!match) {
            if (base === undefined) throw Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL", input: String(text) });
            const from = new URL(base);
            const [, route, query, hash] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(String(text));
            const start = `${from.protocol}//${from.host}`;
            const pathname = route.startsWith("/") ? route : route ? path.posix.join(path.dirname(`${from.pathname}x`), route) : from.pathname;
            match = [, from.protocol, from.username, from.password, from.hostname, from.port, pathname, query ?? (route ? "" : from.search), hash];
            if (route.startsWith("//")) return new URL(`${from.protocol}${text}`);
            void start;
        }
        this.protocol = match[1].toLowerCase();
        this.username = match[2] ?? "";
        this.password = match[3] ?? "";
        this.hostname = (match[4] ?? "").toLowerCase();
        this.port = { "http:": "80", "https:": "443" }[this.protocol] === match[5] ? "" : match[5] ?? "";
        const special = /^(https?|file|wss?|ftp):$/.test(this.protocol);
        this.pathname = special ? encodeURI(decodeSafe(path.posix.normalize(match[6] || "/"))) : match[6];
        this.hash = match[8] ?? "";
        this.searchParams = new URLSearchParams(match[7] ?? "");
    }
    get search() { const query = this.searchParams.toString(); return query ? `?${query}` : ""; }
    set search(value) { this.searchParams = new URLSearchParams(value); }
    get host() { return this.port ? `${this.hostname}:${this.port}` : this.hostname; }
    get origin() { return `${this.protocol}//${this.host}`; }
    get href() {
        const user = this.username ? `${this.username}${this.password ? `:${this.password}` : ""}@` : "";
        const slashes = this.host || this.protocol === "file:" ? "//" : "";
        return `${this.protocol}${slashes}${user}${this.host}${this.pathname}${this.search}${this.hash}`;
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
    static canParse(text, base) { try { new URL(text, base); return true; } catch { return false; } }
}
const decodeSafe = (text) => { try { return decodeURI(text); } catch { return text; } };

class Headers {
    #entries = new Map();
    constructor(init = {}) { for (const [name, value] of typeof init[Symbol.iterator] === "function" ? init : Object.entries(init)) this.append(name, value); }
    append(name, value) { const key = name.toLowerCase(); this.#entries.set(key, this.#entries.has(key) ? `${this.#entries.get(key)}, ${value}` : String(value)); }
    set(name, value) { this.#entries.set(name.toLowerCase(), String(value)); }
    get(name) { return this.#entries.get(name.toLowerCase()) ?? null; }
    has(name) { return this.#entries.has(name.toLowerCase()); }
    delete(name) { this.#entries.delete(name.toLowerCase()); }
    forEach(each) { for (const [name, value] of this.#entries) each(value, name, this); }
    entries() { return this.#entries.entries(); }
    [Symbol.iterator]() { return this.#entries.entries(); }
}
class Response {
    #bytes;
    constructor(body, { status = 200, headers = {} } = {}) {
        this.#bytes = typeof body === "string" ? encodeText(body) : body ?? new Uint8Array();
        this.status = status;
        this.ok = status >= 200 && status < 300;
        this.headers = headers instanceof Headers ? headers : new Headers(headers);
    }
    async text() { return decodeText(this.#bytes); }
    async json() { return JSON.parse(await this.text()); }
    async arrayBuffer() { return this.#bytes.slice().buffer; }
    async bytes() { return this.#bytes; }
}
async function fetch(input, options = {}) {
    options.signal?.throwIfAborted();
    const body = options.body instanceof URLSearchParams ? options.body.toString() : options.body;
    const headers = new Headers(options.headers instanceof Headers ? options.headers : options.headers ?? {});
    if (options.body instanceof URLSearchParams && !headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    let reply;
    try {
        reply = host("fetch", { url: String(input?.url ?? input), method: (options.method ?? "GET").toUpperCase(), headers: [...headers], body: body === undefined ? undefined : String(body) });
    } catch (error) {
        throw Object.assign(new TypeError("fetch failed"), { cause: error });
    }
    return new Response(fromBase64(reply.body), { status: reply.status, headers: new Headers(reply.headers) });
}

// ---- Node's modules

const path = (() => {
    const normalize = (text) => {
        const absolute = text.startsWith("/");
        const parts = [];
        for (const part of text.split("/")) {
            if (part === "" || part === ".") continue;
            if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
            else if (part !== ".." || !absolute) parts.push(part);
        }
        const joined = parts.join("/") + (text.endsWith("/") && parts.length ? "/" : "");
        return absolute ? `/${joined}` : joined || (text.endsWith("/") && text ? "./" : ".");
    };
    const join = (...parts) => { const text = parts.filter((part) => part !== "").join("/"); return text ? normalize(text) : "."; };
    const resolve = (...parts) => {
        let text = "";
        for (const part of parts.reverse()) { if (part) text = text ? `${part}/${text}` : part; if (text.startsWith("/")) break; }
        if (!text.startsWith("/")) text = text ? `${process.cwd()}/${text}` : process.cwd();
        const full = normalize(text);
        return full.length > 1 && full.endsWith("/") ? full.slice(0, -1) : full;
    };
    const trim = (text) => (text.length > 1 ? text.replace(/(.)\/+$/, "$1") : text);
    const dirname = (text) => {
        const at = trim(text).lastIndexOf("/");
        return at < 0 ? "." : at === 0 ? "/" : trim(text.slice(0, at));
    };
    const basename = (text, suffix) => {
        const name = trim(text).split("/").at(-1);
        return suffix && name !== suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    };
    const extname = (text) => { const name = basename(text); const at = name.lastIndexOf("."); return at <= 0 || /^\.+$/.test(name) ? "" : name.slice(at); };
    const relative = (from, to) => {
        const [source, target] = [resolve(from), resolve(to)].map((text) => text.split("/").filter(Boolean));
        let same = 0;
        while (same < source.length && same < target.length && source[same] === target[same]) same++;
        return [...source.slice(same).map(() => ".."), ...target.slice(same)].join("/");
    };
    const parse = (text) => {
        const [base, ext] = [basename(text), extname(text)];
        const root = text.startsWith("/") ? "/" : "";
        const dir = trim(text).includes("/") ? dirname(text) : "";
        return { root, dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
    };
    const posix = { join, resolve, dirname, basename, extname, relative, normalize, parse, isAbsolute: (text) => text.startsWith("/"),
        format: ({ dir, root = "", base, name = "", ext = "" }) => { const file = base ?? name + ext; return dir ? (dir === root ? dir + file : `${dir}/${file}`) : root + file; },
        sep: "/", delimiter: ":" };
    posix.posix = posix;
    return posix;
})();

const environment = host("env");
const process = Object.assign(new EventEmitter(), {
    env: environment.env, argv: environment.argv, argv0: "pi", execPath: environment.argv[0], pid: environment.pid, platform: "linux", arch: "x64",
    version: "v22.0.0", versions: { node: "22.0.0" }, exitCode: undefined,
    cwd: () => host("cwd"),
    exit(code) { host("exit", { code: code ?? 0 }); throw new Error("process.exit()"); },
    nextTick: (fn, ...args) => { queueMicrotask(() => fn(...args)); },
    hrtime: Object.assign(() => { const now = performance.now(); return [Math.floor(now / 1000), Math.floor((now % 1000) * 1e6)]; },
        { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }),
    uptime: () => performance.now() / 1000,
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
    kill: (pid, signal) => host("kill", { pid, signal }),
    stdout: { write: (text) => { host("write", { fd: 1, text: String(text) }); return true; }, isTTY: environment.tty, get columns() { return host("size").columns; }, get rows() { return host("size").rows; } },
    stderr: { write: (text) => { host("write", { fd: 2, text: String(text) }); return true; }, isTTY: environment.tty },
    stdin: { isTTY: environment.tty },
});

const textOf = (bytes, options) => { const encoding = typeof options === "string" ? options : options?.encoding; return encoding ? bytes.toString(encoding) : bytes; };
const fileOf = (target) => (target instanceof URL ? fileURLToPath(target) : String(target));
const dataOf = (data, options) => toBase64(typeof data === "string" ? Buffer.from(data, typeof options === "string" ? options : options?.encoding ?? "utf8") : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
class Stats {
    constructor(fields) { Object.assign(this, fields); for (const name of ["atime", "mtime", "ctime"]) this[name] = new Date(this[`${name}Ms`]); this.birthtime = this.ctime; this.birthtimeMs = this.ctimeMs; }
    isFile() { return (this.mode & 0o170000) === 0o100000; }
    isDirectory() { return (this.mode & 0o170000) === 0o040000; }
    isSymbolicLink() { return (this.mode & 0o170000) === 0o120000; }
}
const removal = { recursive: false, force: false };
const sync = {
    readFile: (file, options) => textOf(Buffer.over(fromBase64(host("fs.read", { path: fileOf(file) }) ?? "")), options),
    writeFile: (file, data, options) => { host("fs.write", { path: fileOf(file), data: dataOf(data, options), append: options?.flag === "a", mode: options?.mode }); },
    appendFile: (file, data, options) => { host("fs.write", { path: fileOf(file), data: dataOf(data, options), append: true, mode: options?.mode }); },
    stat: (file, options) => { try { return new Stats(host("fs.stat", { path: fileOf(file), follow: true })); } catch (error) { if (options?.throwIfNoEntry === false && error.code === "ENOENT") return undefined; throw error; } },
    lstat: (file) => new Stats(host("fs.stat", { path: fileOf(file), follow: false })),
    readdir: (directory, options) => {
        const names = host("fs.list", { path: fileOf(directory) });
        if (!options?.withFileTypes) return names.map(([name]) => name);
        return names.map(([name, mode]) => Object.assign(Object.create(Stats.prototype), { name, parentPath: fileOf(directory), path: fileOf(directory), mode }));
    },
    mkdir: (directory, options) => host("fs.mkdir", { path: fileOf(directory), recursive: options?.recursive === true }),
    rm: (file, options) => { host("fs.remove", { path: fileOf(file), ...removal, ...options }); },
    unlink: (file) => { host("fs.unlink", { path: fileOf(file) }); },
    rmdir: (file, options) => { host("fs.rmdir", { path: fileOf(file), recursive: options?.recursive === true }); },
    rename: (from, to) => { host("fs.rename", { path: fileOf(from), to: fileOf(to) }); },
    copyFile: (from, to) => { host("fs.copy", { path: fileOf(from), to: fileOf(to) }); },
    realpath: (file) => host("fs.realpath", { path: fileOf(file) }),
    access: (file, mode = 0) => { host("fs.access", { path: fileOf(file), mode }); },
    chmod: (file, mode) => { host("fs.chmod", { path: fileOf(file), mode: typeof mode === "string" ? parseInt(mode, 8) : mode }); },
    mkdtemp: (prefix) => { const directory = prefix + Math.random().toString(36).slice(2, 8).padEnd(6, "0"); sync.mkdir(directory); return directory; },
};
const fsPromises = Object.fromEntries(Object.entries(sync).map(([name, run]) => [name, async (...args) => run(...args)]));
function watchFile(file, changed) {
    const seen = () => { try { const { mtimeMs, size } = sync.stat(file); return `${mtimeMs}:${size}`; } catch { return ""; } };
    let last = seen();
    const timer = setInterval(() => { const next = seen(); if (next !== last) { last = next; changed(next === "" ? "rename" : "change"); } }, 200);
    timer.unref();
    return timer;
}
const constants = { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 };
const fs = {
    ...Object.fromEntries(Object.entries(sync).map(([name, run]) => [`${name}Sync`, run])),
    ...Object.fromEntries(Object.entries(sync).map(([name, run]) => [name, (...args) => {
        const done = args.pop();
        fsPromises[name](...args).then((value) => done(null, value), done);
    }])),
    existsSync: (file) => { try { sync.access(file); return true; } catch { return false; } },
    watch: (file, ...rest) => {
        if (!fs.existsSync(file)) throw Object.assign(new Error(`ENOENT: no such file or directory, watch '${fileOf(file)}'`), { code: "ENOENT", errno: -2, syscall: "watch", path: fileOf(file) });
        const watcher = new EventEmitter();
        const listener = rest.findLast((value) => typeof value === "function");
        if (listener) watcher.on("change", listener);
        const timer = watchFile(file, (kind) => watcher.emit("change", kind, path.basename(fileOf(file))));
        return Object.assign(watcher, { close: () => cancel(timer), ref: () => watcher, unref: () => watcher });
    },
    promises: { ...fsPromises, constants }, constants, Stats,
};

function runProgram(command, args, options = {}, script = false) {
    const shell = script || options.shell ? (typeof options.shell === "string" ? options.shell : "/bin/sh") : undefined;
    const argv = shell ? [shell, "-c", [command, ...args].join(" ")] : [command, ...args];
    const input = options.input === undefined ? undefined : typeof options.input === "string" ? options.input : decodeText(options.input);
    if (options.signal?.aborted) return { stdout: "", stderr: "", code: 143, killed: true, truncated: false };
    const result = host("exec", { argv, cwd: options.cwd === undefined ? undefined : fileOf(options.cwd), env: options.env, input, timeout: options.timeout, maxBuffer: options.maxBuffer, inherit: options.stdio === "inherit" });
    if (result.interrupted) shared.interrupt?.();
    return result;
}
function processError(command, args, { stdout, stderr, code, killed, error }) {
    if (error) return Object.assign(new Error(`spawn ${command} ${error}`), { code: error, errno: -2, syscall: `spawn ${command}`, path: command, spawnargs: args });
    return Object.assign(new Error(`Command failed: ${[command, ...args].join(" ")}\n${stderr}`), { code, killed, signal: null, stdout, stderr });
}
function asynchronous(script) {
    const run = (command, ...rest) => {
        const args = Array.isArray(rest[0]) ? rest.shift() : [];
        const done = rest.findLast((value) => typeof value === "function");
        const options = rest.find((value) => value && typeof value === "object") ?? {};
        const child = start(command, args, { ...options, maxBuffer: options.maxBuffer ?? 1024 * 1024 }, script);
        child.result.then((result) => {
            const failed = result.error || result.code !== 0 || result.killed;
            done?.(failed ? processError(command, args, result) : null, result.stdout, result.stderr);
        });
        return child;
    };
    run[CUSTOM] = (...args) => new Promise((resolve, reject) => run(...args, (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr }))));
    return run;
}
const CUSTOM = Symbol.for("nodejs.util.promisify.custom");
/** A program runs to its end once the extension waits; its output then arrives in one piece. */
function start(command, args, options = {}, script = false) {
    const child = new EventEmitter();
    let input = "";
    const stream = () => { const pipe = new EventEmitter(); pipe.setEncoding = (encoding) => { pipe.encoding = encoding; return pipe; }; pipe.pipe = (to) => to; pipe.resume = () => pipe; return pipe; };
    Object.assign(child, { stdout: stream(), stderr: stream(), pid: undefined, killed: false, exitCode: null, signalCode: null, ref: () => child, unref: () => child,
        stdin: Object.assign(new EventEmitter(), { write: (text) => { input += typeof text === "string" ? text : decodeText(text); return true; }, end: (text) => { if (text !== undefined) input += text; } }),
        kill: () => { child.killed = true; return true; } });
    child.result = new Promise((resolve) => setImmediate(() => {
        if (child.killed) options = { ...options, signal: AbortSignal.abort() };
        const result = runProgram(command, args, { ...options, input: input || options.input }, script);
        if (result.error) { if (child.listenerCount("error")) child.emit("error", processError(command, args, result)); resolve(result); return; }
        for (const name of ["stdout", "stderr"]) {
            const bytes = Buffer.from(result[name]);
            if (bytes.length) child[name].emit("data", child[name].encoding ? bytes.toString(child[name].encoding) : bytes);
            child[name].emit("end");
            child[name].emit("close");
        }
        child.exitCode = result.code;
        child.emit("exit", result.code, null);
        child.emit("close", result.code, null);
        resolve(result);
    }));
    return child;
}
function finished(command, args, options, script) {
    const result = runProgram(command, args, options, script);
    if (result.error || result.code !== 0 || result.killed) throw Object.assign(processError(command, args, result), { status: result.error ? null : result.code });
    return textOf(Buffer.from(result.stdout), options);
}
const childProcess = {
    exec: asynchronous(true), execFile: asynchronous(false),
    execSync: (command, options) => finished(command, [], options, true),
    execFileSync: (command, ...rest) => finished(command, Array.isArray(rest[0]) ? rest.shift() : [], rest[0], false),
    spawn: (command, ...rest) => start(command, Array.isArray(rest[0]) ? rest.shift() : [], rest[0]),
    spawnSync: (command, ...rest) => {
        const args = Array.isArray(rest[0]) ? rest.shift() : [];
        const result = runProgram(command, args, rest[0]);
        const [stdout, stderr] = [result.stdout, result.stderr].map((text) => textOf(Buffer.from(text), rest[0]));
        return { pid: 0, status: result.error ? null : result.code, signal: null, stdout, stderr, output: [null, stdout, stderr],
            ...(result.error ? { error: processError(command, args, result) } : {}) };
    },
};
const os = { homedir: () => process.env.HOME ?? "/", tmpdir: () => (process.env.TMPDIR || "/tmp").replace(/(.)\/$/, "$1"), platform: () => "linux", type: () => "Linux", arch: () => "x64",
    release: () => host("uname").release, hostname: () => host("uname").nodename, EOL: "\n", cpus: () => Array.from({ length: host("uname").cpus }, () => ({ model: "", speed: 0 })),
    userInfo: () => ({ username: process.env.USER ?? process.env.LOGNAME ?? "", homedir: os.homedir(), shell: process.env.SHELL ?? null, uid: -1, gid: -1 }) };
const fileURLToPath = (url) => {
    const target = url instanceof URL ? url : new URL(url);
    if (target.protocol !== "file:") throw Object.assign(new TypeError("The URL must be of scheme file"), { code: "ERR_INVALID_URL_SCHEME" });
    return decodeURIComponent(target.pathname);
};
const pathToFileURL = (file) => new URL(`file://${encodeURI(path.resolve(file)).replace(/[?#]/g, encodeURIComponent)}`);
const promisify = (run) => run[CUSTOM] ?? ((...args) => new Promise((resolve, reject) => run(...args, (error, value) => (error ? reject(error) : resolve(value)))));
promisify.custom = CUSTOM;
const util = { promisify, inspect: (value) => inspect(value, 1), format, isDeepStrictEqual: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    stripVTControlCharacters: (text) => text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, ""), TextEncoder, TextDecoder };
const randomBytes = (size) => Buffer.over(Uint8Array.from({ length: size }, () => Math.floor(Math.random() * 256)));
const crypto = { randomUUID: () => host("uuid"), randomBytes: (size) => Buffer.over(fromBase64(host("random", { size }))),
    getRandomValues: (view) => { view.set(crypto.randomBytes(view.length)); return view; },
    createHash: (algorithm) => { const parts = []; const hash = { update(data) { parts.push(typeof data === "string" ? encodeText(data) : data); return hash; },
        digest: (encoding) => textOf(Buffer.over(fromBase64(host("hash", { algorithm, data: toBase64(Buffer.concat(parts)) }))), encoding) }; return hash; } };
void randomBytes;
const wait = (delay, value) => new Promise((resolve) => setTimeout(resolve, delay, value));

const globals = { setTimeout, setInterval, setImmediate, clearTimeout: cancel, clearInterval: cancel, clearImmediate: cancel, require: (name) => modules.get(name.replace(/^node:/, "")), Event, EventTarget, AbortController, AbortSignal,
    TextEncoder, TextDecoder, Buffer, structuredClone, console, URL, URLSearchParams, Headers, Response, fetch, process, crypto, global: globalThis,
    atob: (text) => Buffer.from(text, "base64").toString("latin1"), btoa: (text) => Buffer.from(text, "latin1").toString("base64") };
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });

const modules = new Map(Object.entries({
    fs, "fs/promises": { ...fsPromises, constants }, path, os, child_process: childProcess, url: { URL, URLSearchParams, fileURLToPath, pathToFileURL }, util, crypto,
    events: Object.assign(EventEmitter, { EventEmitter }), buffer: { Buffer }, process, timers: { setTimeout, setInterval, setImmediate, clearTimeout: cancel, clearInterval: cancel },
    "timers/promises": { setTimeout: wait }, assert: Object.assign((value, message) => { if (!value) throw message instanceof Error ? message : new Error(message ?? "Assertion failed"); }, {}),
    module: { createRequire: () => (name) => modules.get(name.replace(/^node:/, "")) },
}));
const shared = globalThis.pi = { host, announce, later, messageOf, modules, timers, structuredClone, abortSignal, AbortController, AbortSignal, encodeText, decodeText, toBase64, path, fs, setTimeout, cancel, inspect, runProgram };
})();
