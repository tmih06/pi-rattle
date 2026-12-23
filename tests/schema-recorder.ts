// Stands in for packages/schema's src/index.ts and src/coerce.ts in its own tests, and writes down every check, error
// list and conversion that they ask for with the result, for schema-parity.mjs to repeat natively.
import { appendFileSync } from "node:fs";
import * as original from "pi-schema-original/index.ts";
import { Coercer as OriginalCoercer } from "pi-schema-original/coerce.ts";

export * from "pi-schema-original/index.ts";

export function record(method: string, schema: unknown, options: original.CompileOptions, value: unknown, run: () => unknown) {
    let outcome: { result?: unknown; error?: string };
    try {
        outcome = { result: run() };
    } catch (error) {
        outcome = { error: String((error as Error)?.message) };
    }
    const settings = {
        draft7: options.draft === "7",
        formats: options.formats !== undefined,
        rejectUnresolved: options.unresolvedRefs === "reject",
        documents: options.schemas ?? {},
    };
    const call = { method, schema, options: settings, value: method === "schema.compile" ? null : value, ...outcome };
    const custom = Object.keys(options.formats ?? {}).length > 0 && !("uri-template" in (options.formats ?? {}));
    const kept = method === "schema.compile" && "result" in outcome ? { ...call, result: true } : call;
    const line = !custom && isJson(kept) ? JSON.stringify(kept) : "skip";
    appendFileSync(process.env.PI_SCHEMA_RECORD as string, `${line}\n`);
    if (outcome.error !== undefined && !("result" in outcome)) return run();
    return outcome.result;
}

/** Whether JSON keeps all of `value`. */
function isJson(value: unknown, parents: unknown[] = []): boolean {
    if (typeof value === "string") return value.isWellFormed();
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || parents.includes(value)) return false;
    const inside = [...parents, value];
    if (Array.isArray(value)) return Array.from(value).every((item) => isJson(item, inside));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return false;
    return Object.values(value).every((item) => isJson(item, inside));
}

const compileOriginal = original.compile as (schema: original.JsonSchema, options?: original.CompileOptions) => any;

export function compile(schema: original.JsonSchema, options: original.CompileOptions = {}) {
    const validator = record("schema.compile", schema, options, undefined, () => ({ validator: compileOriginal(schema, options) }));
    const native = (validator as any)?.validator ?? compileOriginal(schema, options);
    const { check } = native;
    const wrapped = Object.create(native);
    wrapped.check = (value: unknown) => record("schema.accepts", schema, options, value, () => check(value));
    wrapped.errors = (value: unknown) => record("schema.problems", schema, options, value, () => native.errors(value));
    if (options.coerce) wrapped.coerce = (value: unknown) => record("schema.coerce", schema, options, value, () => native.coerce(value));
    return wrapped;
}

export class Coercer extends OriginalCoercer {
    readonly #schema: unknown;
    constructor(compiler: any, schema: unknown) {
        super(compiler, schema);
        this.#schema = schema;
    }
    convertOnly(value: unknown) {
        return record("schema.convert", this.#schema, { formats: { "uri-template": () => true } }, value, () => super.convertOnly(value));
    }
}
