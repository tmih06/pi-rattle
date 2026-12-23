// Checks the native JSON Schema code against Pi's packages/schema: first every call that Pi's own tests make, among
// them the whole JSON-Schema-Test-Suite, then random schemas and values. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

const piRoot = realpathSync(process.env.PI_ROOT ?? "../pi");
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const root = join(piRoot, "packages/schema");
const directory = mkdtempSync(join(tmpdir(), "pi-rattle-schema-"));
const recording = join(directory, "calls.jsonl");
const native = new NativeSimulation(binary, directory, process.env);
const differences = [];
const show = Number(process.env.SHOW ?? 5);

async function same(call) {
    const params = { schema: call.schema, value: call.value, options: call.options };
    let outcome;
    try {
        outcome = { result: await native.request(call.method === "schema.compile" ? "schema.accepts" : call.method, params) };
    } catch (error) {
        outcome = { error: error.message };
    }
    const matches = call.method === "schema.compile" ? ("error" in outcome) === ("error" in call)
        : "error" in call ? "error" in outcome : isDeepStrictEqual(outcome.result, call.result);
    if (matches) return;
    differences.push(call.method);
    if (differences.length <= show) {
        const { options: { documents, ...options }, ...rest } = call;
        console.error(JSON.stringify({ ...rest, options, native: outcome }).slice(0, 1500));
    }
}

/** Repeats many calls at a time. */
async function repeat(calls) {
    for (let at = 0; at < calls.length; at += 64) await Promise.all(calls.slice(at, at + 64).map(same));
}

try {
    await native.hello();
    await native.request("init", {});
    const run = spawnSync(process.execPath, [join(piRoot, "node_modules/vitest/dist/cli.js"), "run", "--config",
        fileURLToPath(new URL("schema-vitest.config.mjs", import.meta.url))], {
        cwd: root, encoding: "utf8", env: { ...process.env, PI_SCHEMA_ROOT: root, PI_SCHEMA_RECORD: recording },
    });
    if (run.status !== 0) console.error(run.stdout.slice(-3000), run.stderr.slice(-3000));
    assert.equal(run.status, 0, "Pi's schema tests fail while they are recorded");
    const lines = readFileSync(recording, "utf8").trimEnd().split("\n");
    const calls = [...new Set(lines.filter((line) => line !== "skip"))].map((line) => JSON.parse(line));
    // The test documents are only needed where a schema refers to another one.
    for (const call of calls) {
        if (call.options.documents && !JSON.stringify(call.schema).includes("ef\":")) delete call.options.documents;
    }
    await repeat(calls);
    const skipped = lines.filter((line) => line === "skip").length;
    console.log(`${calls.length} different calls of Pi's tests, ${differences.length} differ; ${skipped} more of ${lines.length} use values that JSON lacks`);

    const { compile } = await import(pathToFileURL(join(root, "dist/index.js")).href);
    const { formats } = await import(pathToFileURL(join(root, "dist/formats/index.js")).href);
    let seed = Number(process.env.SEED ?? 1);
    const random = (count) => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % count;
    };
    const pick = (list) => list[random(list.length)];
    const names = ["a", "b", "c", "1", "10", "x-y", "a/b", "~"];
    const texts = ["", "0", "1", "true", "FALSE", "null", "3.5", " 7 ", "1e3", "0x1F", "abc", "é😀", "12n", "-0", "Infinity", "1.", ".5", "2024-02-30",
        "2024-02-29", "2024-02-29T10:00:60Z", "23:59:60Z", "a@b.c", "example.com", "xn--bcher-kva.de", "bücher.de", "http://a.b/c?d#e", "//x", "::1", "1.2.3.4",
        "/a~1b", "0#", "P1DT2H", "{a}", "[", "undefined", "-1"];
    const numbers = [0, 1, -1, 2, 3.5, 0.1, 0.3, 1e21, 1.5e300, 5e-7, 100, -2.5, 9007199254740993];
    const value = (depth) => {
        switch (random(depth > 0 ? 8 : 5)) {
            case 0: return pick([null, true, false]);
            case 1: case 2: return pick(numbers);
            case 3: case 4: return pick(texts);
            case 5: case 6: return Object.fromEntries(Array.from({ length: random(4) }, () => [pick(names), value(depth - 1)]));
            default: return Array.from({ length: random(4) }, () => value(depth - 1));
        }
    };
    const kinds = ["string", "number", "integer", "boolean", "null", "array", "object"];
    // A `$ref` only stands where the value gets smaller, else a schema could refer to itself without end.
    const inside = new Set(["items", "prefixItems", "contains", "properties", "patternProperties", "additionalProperties"]);
    const schemas = (depth, count) => Array.from({ length: 1 + random(count) }, () => schema(depth));
    const members = (depth) => Object.fromEntries(Array.from({ length: 1 + random(3) }, () => [pick(names), schema(depth)]));
    const keywords = {
        type: () => (random(4) ? pick(kinds) : [...new Set([pick(kinds), pick(kinds)])]),
        const: () => value(1),
        enum: () => Array.from({ length: 1 + random(3) }, () => value(1)),
        minimum: () => pick(numbers), maximum: () => pick(numbers), exclusiveMinimum: () => pick(numbers), exclusiveMaximum: () => pick(numbers),
        multipleOf: () => pick([1, 2, 0.1, 0.01, 1e-7]),
        minLength: () => random(4), maxLength: () => random(5), pattern: () => pick(["^a", "\\d", "^\\p{L}+$", "b|c", "\\-"]),
        format: () => pick(Object.keys(formats)),
        minItems: () => random(3), maxItems: () => random(4), uniqueItems: () => pick([true, false]),
        minProperties: () => random(3), maxProperties: () => random(4),
        required: () => [...new Set([pick(names), pick(names)])],
        items: (depth) => schema(depth), prefixItems: (depth) => schemas(depth, 2), contains: (depth) => schema(depth),
        minContains: () => random(3), maxContains: () => random(3),
        properties: members, patternProperties: (depth) => ({ [pick(["^a", "\\d", "b"])]: schema(depth) }),
        additionalProperties: (depth) => (random(2) ? false : schema(depth)), propertyNames: (depth) => schema(depth),
        dependentRequired: () => ({ [pick(names)]: [pick(names)] }), dependentSchemas: members,
        anyOf: (depth) => schemas(depth, 3), oneOf: (depth) => schemas(depth, 3), allOf: (depth) => schemas(depth, 2),
        not: (depth) => schema(depth), if: (depth) => schema(depth), then: (depth) => schema(depth), else: (depth) => schema(depth),
        unevaluatedProperties: () => false, unevaluatedItems: () => false,
        $ref: () => pick(["#", "#/$defs/a", "#/$defs/b"]),
    };
    const common = ["type", "type", "properties", "items", "anyOf", "enum", "const", "format"];
    const all = Object.keys(keywords);
    let shrinks = false;
    function schema(depth) {
        const allowed = shrinks;
        if (random(25) === 0) return pick([true, false]);
        return Object.fromEntries(Array.from({ length: 1 + random(3) }, () => pick(random(2) ? common : all))
            .filter((name) => depth > 0 || !/items$|rops|erties|Of$|not|if|then|else|contains$|Schemas/i.test(name) || /^(min|max|unique)/.test(name))
            .filter((name) => allowed || name !== "$ref")
            .map((name) => {
                shrinks = inside.has(name);
                return [name, keywords[name](depth - 1)];
            }));
    }
    const before = differences.length;
    const made = [];
    for (let count = 0; count < Number(process.env.RANDOM_SCHEMAS ?? 4000); count++) {
        shrinks = false;
        const root = schema(3);
        const tested = typeof root === "object" ? { ...root, $defs: { a: ((shrinks = false), schema(1)), b: ((shrinks = false), schema(2)) } } : root;
        const settings = { formats: random(2) === 0, draft7: random(4) === 0, rejectUnresolved: random(2) === 0 };
        const options = { coerce: true, unresolvedRefs: settings.rejectUnresolved ? "reject" : "throw", draft: settings.draft7 ? "7" : "2020-12" };
        if (settings.formats) options.formats = formats;
        let validator;
        try {
            validator = compile(tested, options);
        } catch (error) {
            made.push({ method: "schema.compile", schema: tested, value: null, options: settings, error: error.message });
            continue;
        }
        for (let tries = 0; tries < 3; tries++) {
            const input = value(3);
            for (const [method, run] of [["schema.problems", () => validator.errors(input)], ["schema.coerce", () => validator.coerce(input)]]) {
                const call = { method, schema: tested, value: input, options: settings };
                try {
                    call.result = JSON.parse(JSON.stringify(run()));
                } catch (error) {
                    // A schema that refers to itself without end.
                    if (!(error instanceof RangeError)) call.error = error.message;
                    else continue;
                }
                made.push(call);
            }
        }
    }
    await repeat(made);
    console.log(`${made.length} calls with random schemas, ${differences.length - before} differ`);
    if (differences.length) {
        console.error(differences.reduce((counts, name) => ({ ...counts, [name]: (counts[name] ?? 0) + 1 }), {}));
        process.exitCode = 1;
    } else console.log("ok schema");
} finally {
    await native.close();
    rmSync(directory, { recursive: true });
}
