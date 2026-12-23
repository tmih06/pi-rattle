// Checks what the native code says about tools (declarations, `api()`, the searches and descriptions) against Pi's
// packages/codemode, for random tools, namespaces and questions. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

const piRoot = realpathSync(process.env.PI_ROOT ?? "../pi");
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const load = (file) => import(pathToFileURL(join(piRoot, "packages/codemode/dist", file)));
const { discover, namedNamespaces } = await load("discovery.js");
const { describeToolOutput } = await load("declarations.js");
const directory = mkdtempSync(join(tmpdir(), "pi-rattle-codemode-"));
const native = new NativeSimulation(binary, directory, process.env);
const rounds = Number(process.env.ROUNDS ?? 6000);
const show = Number(process.env.SHOW ?? 3);

let state = Number(process.env.SEED ?? 20261223);
function random() {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}
const below = (count) => Math.floor(random() * count);
const pick = (values) => values[below(values.length)];
const chance = (share) => random() < share;
const many = (most, make) => Array.from({ length: below(most + 1) }, make);

const words = ["search", "issues", "issue", "create", "Create", "pull requests", "the", "of", "boxes", "queries", "class", "getHTTPResponse",
    "list_files", "Übergröße", "naïve", "日本語", "file2Name", "status.", "e.g. this", "*/", "\n", "\r\n", "  ", "analyses", "x", "repo's", "🚀 launch", "ß"];
const names = ["query", "id", "limit", "owner", "file-path", "with space", "1st", "$ref2", "über", "a", "Z", "nested", "items", "is_error", ""];
const text = (most = 8) => many(most, () => pick(words)).join(" ");
const limits = { minimum: [0, 1, -5, 1.5], maximum: [10, 100, 1e21], exclusiveMinimum: [0, 3, true], exclusiveMaximum: [9, true], multipleOf: [2, 0.1],
    minLength: [1, 3], maxLength: [5], pattern: ["^a+$", "x\ny", "p".repeat(90)], format: ["date-time", "uri"], minItems: [1], maxItems: [4], uniqueItems: [true, false] };

function schema(depth) {
    const made = {};
    if (chance(0.4)) made.description = text();
    if (chance(0.15)) made.title = pick(["Issue", "User", "not a name", "Repo"]);
    for (const key in limits) if (chance(0.06)) made[key] = pick(limits[key]);
    if (chance(0.1)) made.default = pick([null, 0, "text", [1, "a"], { a: 1 }, true]);
    if (chance(0.05)) made.deprecated = true;
    const deeper = () => chance(0.05) ? pick([true, false]) : schema(depth - 1);
    const kind = depth <= 0 ? below(6) : below(16);
    if (kind === 0) made.type = "string";
    else if (kind === 1) made.type = pick(["number", "integer"]);
    else if (kind === 2) made.type = pick(["boolean", "null", "strange"]);
    else if (kind === 3) made.enum = many(4, () => pick(["open", "closed", 1, null, true, "a|b", 'say "hi"']));
    else if (kind === 4) made.const = pick(["fixed", 3, false, null, { a: [1] }]);
    else if (kind === 5) made.$ref = pick(["#/$defs/Issue", "#/$defs/User", "#/$defs/none", "#", "other.json", "#/$defs/a~1b", "#/$defs/a%20b"]);
    else if (kind === 6) made[pick(["anyOf", "oneOf"])] = many(3, deeper);
    else if (kind === 7) made.allOf = many(3, deeper);
    else if (kind === 8) made.type = many(3, () => pick(["string", "null", "object", "array", "integer"]));
    else if (kind <= 10) {
        if (chance(0.8)) made.type = "array";
        const form = below(5);
        if (form < 3) made.items = deeper();
        else if (form === 3) made[pick(["prefixItems", "items"])] = many(3, deeper);
    } else {
        if (chance(0.9)) made.type = "object";
        if (chance(0.95)) made.properties = Object.fromEntries(many(5, () => [pick(names), deeper()]));
        if (chance(0.6)) made.required = many(3, () => pick(names));
        if (chance(0.3)) made.additionalProperties = chance(0.6) ? chance(0.5) : deeper();
    }
    return made;
}

function parameters(depth) {
    const made = chance(0.8) ? { type: "object", properties: Object.fromEntries(many(5, () => [pick(names), schema(depth)])), required: many(3, () => pick(names)) } : schema(depth);
    if (chance(0.5)) made.$defs = { Issue: schema(2), User: schema(1), "a/b": schema(1), "a b": schema(0) };
    return made;
}

function catalog() {
    const namespaces = [...new Set(many(4, () => pick(["mcp__github", "docs", "my-server", "GitLab", "mcp__docs"])))].map((name) => ({
        name,
        ...(chance(0.3) ? { aliases: many(2, () => pick(["gh", "Docs.v2", "lab"])) } : {}),
        ...(chance(0.6) ? { description: text() } : {}),
        ...(chance(0.5) ? { instructions: text(chance(0.2) ? 90 : 12) } : {}),
        ...(chance(0.3) ? { pending: true } : {}),
    }));
    const taken = new Set();
    const tools = many(chance(0.15) ? 40 : 8, () => {
        const namespace = chance(0.7) && namespaces.length > 0 ? pick(namespaces).name : undefined;
        const own = pick(["get_me", "search-issues", "createIssue", "list_files", "ls", "getHTTP", "delete", "read"]) + (chance(0.4) ? below(30) : "");
        return { name: namespace && chance(0.8) ? `${namespace}__${own}` : own, description: text(chance(0.1) ? 150 : 14), inputSchema: parameters(2),
            ...(chance(0.6) ? { outputSchema: parameters(3) } : {}), ...(namespace ? { namespace } : {}) };
    }).filter(({ name }) => !taken.has(name) && taken.add(name));
    return { tools, namespaces };
}

function question({ tools, namespaces }) {
    const name = () => {
        const known = [...tools, ...namespaces].map((entry) => entry.name);
        const found = known.length > 0 && chance(0.85) ? pick(known) : pick(["gh", "docs.read", "nothing", "github/get_me", "issues"]);
        return pick([(n) => n, (n) => n.toUpperCase(), (n) => n.replace("__", "."), (n) => n.split("__").at(-1), (n) => ` ${n}`])(found);
    };
    const query = () => chance(0.1) ? "" : chance(0.2) ? name() : text(4);
    const global = pick(["api", "api", "searchTools", "describeTool", "describeNamespace"]);
    if (global === "searchTools") {
        return [global, [query(), ...(chance(0.5) ? [{ ...(chance(0.5) ? { limit: pick([1, 3, 20, 0, 1.5]) } : {}), ...(chance(0.5) ? { namespace: name() } : {}) }] : [])]];
    }
    if (global !== "api") return [global, [chance(0.05) ? 3 : name()]];
    const argument = () => pick([name, name, () => ({ query: query(), ...(chance(0.4) ? { namespace: name() } : {}), ...(chance(0.3) ? { limit: pick([1, 2, 9, -1]) } : {}) }),
        () => ({ namespace: name() }), () => ({}), () => [name(), name()]])();
    return [global, [argument(), ...many(2, argument)]];
}

const attempt = async (answer) => {
    try { return { answer: (await answer()) ?? null }; } catch (error) { return { error: error.message }; }
};
let differences = 0;
async function compare(global, made, args, expected) {
    const params = { global, args, tools: made.tools.map(({ inputSchema, ...tool }) => ({ ...tool, parameters: inputSchema })),
        namespaces: made.namespaces.map(({ pending, ...namespace }) => ({ ...namespace, ...(pending ? { connecting: true } : {}) })) };
    const [wanted, given] = [await attempt(expected), await native.request("codemode.discover", params)];
    if (isDeepStrictEqual(wanted, given)) return;
    differences += 1;
    if (differences > show) return;
    const [left, right] = [wanted, given].map((outcome) => typeof outcome.answer === "string" ? outcome.answer : JSON.stringify(outcome));
    let at = 0;
    while (at < left.length && left[at] === right[at]) at += 1;
    console.error(`${global}(${JSON.stringify(args)})\n  Pi:     ${JSON.stringify(left.slice(Math.max(0, at - 150), at + 150))}\n  native: ${JSON.stringify(right.slice(Math.max(0, at - 150), at + 150))}`);
}

try {
    await native.hello();
    await native.request("init", {});
    let compared = 0;
    for (let round = 0; round < rounds; round += 32) {
        await Promise.all(Array.from({ length: 32 }, async () => {
            // What a process prints of a schema is what it reads back, so Pi gets the same.
            const made = JSON.parse(JSON.stringify(catalog()));
            const [global, args] = question(made);
            compared += 1;
            await compare(global, made, args, () => discover(made, global, args));
            await compare(`#${global}`, made, args, () => namedNamespaces(made, global, args).map((namespace) => namespace.name));
            const tool = made.tools.find((tool) => tool.outputSchema);
            if (tool) await compare("output", { tools: [tool], namespaces: [] }, [], () => describeToolOutput(tool.name, tool.outputSchema));
        }));
    }
    assert.equal(differences, 0, `${differences} answers differ from Pi's`);
    console.log(`${compared} questions about random tools answered as in Pi`);
} finally {
    await native.close();
    rmSync(directory, { recursive: true, force: true });
}
