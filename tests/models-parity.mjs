// Compares the native model list and model lookup with Pi's: every built-in model, models.json changes, keys, and then
// random names, parts of names and patterns. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

const piRoot = realpathSync(process.env.PI_ROOT ?? "../pi");
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const load = (path) => import(pathToFileURL(join(piRoot, "packages/coding-agent/dist/core", path)).href);
const show = Number(process.env.SHOW ?? 5);
const rounds = Number(process.env.ROUNDS ?? 3000);
let checks = 0;
let differences = 0;

const embedded = spawnSync(process.execPath, [fileURLToPath(new URL("./model-catalog.mjs", import.meta.url))],
	{ env: { ...process.env, PI_ROOT: piRoot }, encoding: "utf8" });
assert.equal(embedded.status, 0, embedded.stderr);

const { ModelRuntime } = await load("model-runtime.js");
const resolver = await load("model-resolver.js");

function same(question, actual, expected) {
	checks++;
	expected = JSON.parse(JSON.stringify(expected ?? null));
	if (isDeepStrictEqual(actual, expected) || ++differences > show) return;
	console.log(JSON.stringify(question).slice(0, 300), "\n  Pi:    ", JSON.stringify(expected).slice(0, 700), "\n  native:", JSON.stringify(actual).slice(0, 700));
}

let seed = Number(process.env.SEED ?? 1);
const random = (count) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % count; };
const pick = (list) => list[random(list.length)];

const custom = {
	providers: {
		openai: { baseUrl: "http://localhost:1/v1", compat: { supportsStore: false }, modelOverrides: {
			"gpt-6.2-sol": { name: "Mine", cost: { input: 1 }, thinkingLevelMap: { low: null }, contextWindow: 1000, headers: { "x-a": "b" },
				inputLimits: { images: { resize: { maxWidth: 10 } } }, compat: { supportsStrictMode: false }, samplingParamsByThinkingLevel: { high: { a: 1 } } },
		} },
		anthropic: { models: [{ id: "claude-new" }, { id: "claude-opus-5-5", name: "Replaced", reasoning: true }] },
		openrouter: { apiKey: "literal", compat: { openRouterRouting: { only: ["a"] } }, modelOverrides: {
			"moonshotai/kimi-k2.7-code": { compat: { openRouterRouting: { order: ["b"] } } } } },
		groq: {},
		"local/one": { baseUrl: "http://localhost:2/v1", api: "openai-completions", apiKey: "$LOCAL_KEY", compat: { maxTokensField: "max_tokens" },
			models: [{ id: "gpt-6.2-sol" }, { id: "a/b", name: "Other Name", input: ["text", "image"], compat: { thinkingFormat: "zai" } },
				{ id: "odd[1m]" }, { id: "with:high" }, { id: "Upper-Case" }, { id: "dated-20250101" }, { id: "dated-20250601" }] },
		local: { baseUrl: "http://localhost:3/v1", api: "openai-completions", apiKey: "!echo key", models: [{ id: "one/a/b" }, { id: "GPT-6.2-sol" }] },
		broken: { baseUrl: "http://localhost:4", models: [{ id: "x" }] },
	},
};
const states = [
	{ config: { providers: {} }, auth: {}, env: {} },
	{ config: { providers: {} }, auth: {}, env: { OPENAI_API_KEY: "a", XAI_API_KEY: "b" } },
	{ config: { providers: {} }, auth: { google: { type: "api_key", key: "a" } }, env: { ANTHROPIC_AUTH_TOKEN: "t", CLOUDFLARE_API_KEY: "c", CLOUDFLARE_ACCOUNT_ID: "d" } },
	{ config: custom, auth: { "cloudflare-ai-gateway": { type: "api_key", key: "a", env: { CLOUDFLARE_ACCOUNT_ID: "b", CLOUDFLARE_GATEWAY_ID: "c" } } }, env: { GROQ_API_KEY: "a", OPENROUTER_API_KEY: "" } },
	{ config: custom, auth: { "cloudflare-workers-ai": { type: "api_key", key: "a" } }, env: { LOCAL_KEY: "a", ZAI_API_KEY: "z" } },
];
const unusable = ["amazon-bedrock", "azure", "github-copilot", "google-vertex", "mistral", "openai-codex", "radius", "typesafe", "google-ai-ultra"];
const levels = ["off", "low", "high", "max", "medum", "exacto", ""];

for (const [index, state] of states.entries()) {
	const directory = mkdtempSync(join(tmpdir(), "pi-rattle-models-"));
	const file = (name, value) => { writeFileSync(join(directory, name), JSON.stringify(value)); return join(directory, name); };
	for (const name of Object.keys(process.env)) if (/_API_KEY$|_TOKEN$|^AWS_|^GOOGLE_|^GCLOUD_/.test(name)) delete process.env[name];
	Object.assign(process.env, state.env, { PI_OFFLINE: "1" });
	const native = new NativeSimulation(binary, directory, process.env);
	try {
		await native.hello();
		await native.request("init", {});
		const runtime = await ModelRuntime.create({ authPath: file("auth.json", state.auth), modelsPath: file("models.json", state.config) });
		const models = runtime.getModels();
		const ask = (params) => native.request("models.resolve", { config: state.config, credentials: state.auth, ...params });
		const all = await ask({ all: true });
		same(["count", index], all.models.length, models.length);
		for (const [at, model] of models.entries()) same(["model", index, model.provider, model.id], all.models[at], model);
		same(["errors", index], all.errors.join("\n\n"), runtime.getError() ?? "");

		const queries = [{}];
		for (const provider of runtime.getProviders()) if (!unusable.includes(provider.id)) queries.push({ auth: provider.id });
		const providers = [...new Set(models.map((model) => model.provider))];
		const part = (text) => { const from = random(text.length); return text.slice(from, from + 1 + random(text.length - from)); };
		const swap = (text) => random(4) ? text : text.toUpperCase();
		const name = () => {
			const model = pick(models);
			const text = [() => model.id, () => `${model.provider}/${model.id}`, () => part(model.id), () => `${model.provider}/${part(model.id)}`,
				() => part(model.name), () => `${pick(providers)}/${model.id}`, () => `${model.provider}/unknown-${random(9)}`, () => ` ${model.id} `][random(8)]();
			return swap(random(3) ? text : `${text}:${pick(levels)}`);
		};
		const glob = () => {
			const model = pick(models);
			let text = random(2) ? model.id : `${model.provider}/${model.id}`;
			for (let count = 1 + random(2); count > 0; count--) {
				const at = random(text.length + 1);
				const wild = pick(["*", "*", "**", "?", "[a-z]", "[!0-9]", "[^a]", "{a,b*}", "{1..9}", "\\", "["]);
				text = text.slice(0, at) + wild + text.slice(at + random(6));
			}
			return swap(random(5) ? text : `${text}:${pick(levels)}`);
		};
		for (let count = 0; count < rounds / states.length; count++) {
			const kind = random(4);
			if (kind === 0) queries.push({ exact: name() });
			else if (kind === 1) queries.push({ scope: Array.from({ length: 1 + random(3) }, () => random(2) ? name() : glob()) });
			else queries.push({ model: name(), ...(random(4) === 0 && { provider: swap(random(9) ? pick(providers) : "nobody") }),
				...(random(4) === 0 && { thinking: pick(["off", "high"]) }), inline: random(5) === 0 });
		}
		const answers = await ask({ queries });
		const reference = (model) => model && `${model.provider}/${model.id}`;
		for (const [at, query] of queries.entries()) {
			let expected;
			if (query.exact !== undefined) expected = reference(resolver.findExactModelReferenceMatch(query.exact, models));
			else if (query.scope) {
				const { scopedModels, diagnostics } = resolver.resolveModelScopeFromModels(query.scope, models);
				expected = { models: scopedModels.map((scoped) => [reference(scoped.model), scoped.thinkingLevel ?? null]), warnings: diagnostics.map((entry) => entry.message) };
			} else if (query.model !== undefined) {
				const { model, thinkingLevel, warning, error } = resolver.resolveCliModel({ cliProvider: query.provider, cliModel: query.model,
					cliThinking: query.thinking, inlineApiKey: query.inline, modelRuntime: runtime });
				expected = error ? { error } : { model, thinking: thinkingLevel ?? null, warning: warning ?? null };
			} else if (query.auth) expected = runtime.hasConfiguredAuth(query.auth);
			else expected = reference((await resolver.findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime: runtime })).model);
			same(query, answers[at], expected);
		}
	} finally {
		await native.close();
		rmSync(directory, { recursive: true });
	}
	for (const name of Object.keys(state.env)) delete process.env[name];
}
console.log(`${checks} model checks, ${differences} differences`);
process.exit(differences ? 1 : 0);
