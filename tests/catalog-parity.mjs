#!/usr/bin/env node
// Compares how Pi and the port refresh model lists: what they request, keep in models-store.json, and offer.
// Both get the lists from a local server in place of pi.dev and OpenRouter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.env.PI_ROOT;
const candidate = process.env.PI_CANDIDATE;
if (!root || !candidate) throw new Error("PI_ROOT must name a built Pi checkout and PI_CANDIDATE the program");
const later = "Fri, 01 Jan 2100 10:20:30 GMT";
const earlier = "Mon, 29 Feb 2016 23:59:59 GMT";
const model = (id, more = {}) => ({ id, name: `Name of ${id}`, api: "openai-completions", provider: "wrong", baseUrl: "https://example.test/v1",
	reasoning: false, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100, ...more });
const stored = (models, more) => ({ models: models.map((entry) => ({ ...entry, provider: more.provider })), ...more, provider: undefined });
const served = (id, more = {}) => ({ id, name: `Name of ${id}`, reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000, maxTokens: 100, ...more });
const keys = { openai: "k", groq: "k", cerebras: "k", deepseek: "k", xai: "k", together: "k", fireworks: "k", mistral: "k", openrouter: "orkey" };
const cases = {
	"new lists": {
		answers: {
			openai: [200, { models: [model("gpt-new"), model("gpt-5.4", { name: "Changed" }), model("odd", { type: "speech" }), model("draws", { type: "image" })] },
				{ "last-modified": later, etag: '"one"' }],
			groq: [200, [model("too-old")], { "last-modified": earlier }],
			deepseek: [200, { a: model("by-key") }, { "last-modified": later }],
			cerebras: [404, {}],
			xai: [500, {}],
			together: [200, "text"],
		},
	},
	"kept lists": {
		store: {
			openai: stored([model("kept")], { provider: "openai", lastModified: Date.parse(later), etag: '"one"', checkedAt: 5 }),
			groq: stored([model("fresh")], { provider: "groq", lastModified: Date.parse(later), checkedAt: Date.now() - 1000 }),
			deepseek: stored([model("dateless")], { provider: "deepseek", checkedAt: Date.now() - 1000 }),
			xai: stored([model("survives")], { provider: "xai", lastModified: Date.parse(later), etag: '"x"', checkedAt: 7 }),
			// Pi still offers a newer list until its next start when the server no longer has it; the port drops it at once.
			cerebras: stored([model("goes")], { provider: "cerebras", lastModified: Date.parse(earlier), etag: '"c"', checkedAt: 7 }),
			mistral: stored([], { provider: "mistral", lastModified: 0, etag: '"empty"', checkedAt: 7 }),
		},
		answers: { openai: [304], xai: [503, {}], cerebras: [501, {}], deepseek: [200, [], { "last-modified": later }] },
	},
	"the models of an OpenRouter key": {
		keys: { openrouter: "orkey" },
		answers: { openrouter: [200, [model("vendor/new"), model("vendor/picture", { type: "image", api: "openrouter-images" })], { "last-modified": later }] },
		user: [200, { data: [
			{ id: "vendor/new", context_length: 5000, top_provider: { context_length: null, max_completion_tokens: 77 },
				pricing: { prompt: "0.0000012345678", completion: "-1", overrides: [{ min_prompt_tokens: 200000, prompt: "0.000003" }, { utc_start: 3, prompt: "1" }] } },
			{ id: "openai/gpt-5.4", top_provider: { context_length: 9000 }, pricing: { prompt: "0", completion: "0.00001", input_cache_read: "junk" } },
			{ id: "unknown/model" }, { name: "no id" },
		] }],
	},
	"an OpenRouter key that is refused": { keys: { openrouter: "orkey" }, answers: { openrouter: [404] }, user: [403, {}] },
	"an OpenRouter list that fails": { keys: { openrouter: "orkey" }, answers: { openrouter: [404] }, user: [200, { nothing: true }] },
	"an old OpenRouter list": {
		keys: { openrouter: "orkey" },
		store: { openrouter: stored([model("one/chat"), model("one/image", { type: "image", api: "openrouter-images" })], { provider: "openrouter", checkedAt: 3 }) },
		answers: { openrouter: [400, {}] },
	},
	"changes in models.json": {
		keys: { openai: "k" },
		config: { providers: { openai: { modelOverrides: { "gpt-new": { name: "Overridden" } } }, own: { baseUrl: "https://own.test", api: "openai-completions", apiKey: "k", models: [{ id: "own-model" }] } } },
		answers: { openai: [200, [model("gpt-new")], { "last-modified": later }] },
	},
	"the models of a Radius key": {
		keys: { radius: "rkey" },
		store: { radius: { models: [{ ...served("old"), api: "pi-messages", provider: "radius", baseUrl: "https://old.test/v1" }], checkedAt: 5, source: "https://other.test" } },
		answers: {},
		gateway: [200, { baseUrl: "https://gate.test/v1", models: [served("chat"), { id: "incomplete" }, served("odd", { reasoning: "yes" }), served("more", { api: "x", extra: [1] })],
			decision: [{ id: "judge", name: "Judge", input: ["text"], cost: {}, contextWindow: 5 }, { id: "no" }],
			images: [{ id: "draw", name: "Draw", input: ["text", "audio"], output: ["image", "video"], cost: {} }, { id: "text", name: "T", input: [], output: ["text"], cost: {} }] }],
	},
	"a Radius that is down": {
		keys: { radius: "rkey" },
		store: { radius: { models: [{ ...served("kept"), api: "pi-messages", provider: "radius", baseUrl: "https://gate.test/v1" }], checkedAt: 5, source: "https://radius.pi.dev" } },
		answers: {}, gateway: [500, {}],
	},
	"a Radius account whose token is over": {
		credentials: { radius: { type: "oauth", access: "old", refresh: "spent", expires: 5, gateway: "https://radius.pi.dev" } },
		answers: {}, tokens: [200, { access_token: "new", refresh_token: "next", expires_in: 3600, scope: "gateway" }],
		gateway: [200, { baseUrl: "https://gate.test/v1", models: [served("chat")] }],
	},
	"a Radius account that another gateway gave": {
		credentials: { radius: { type: "oauth", access: "old", refresh: "spent", expires: 5e12, gateway: "https://other.test" } },
		answers: {}, gateway: [200, { baseUrl: "https://gate.test/v1", models: [served("chat")] }],
	},
	"gateways of the user": {
		credentials: { mine: { type: "oauth", access: "token", refresh: "r", expires: 5e12 }, openai: { type: "api_key", key: "k" } },
		config: { providers: { mine: { name: "My gateway", oauth: "radius", baseUrl: "ADDRESS/v1/", modelOverrides: { chat: { name: "Renamed" } }, models: [{ id: "own", api: "openai-completions" }] },
			openai: { oauth: "radius", baseUrl: "ADDRESS/v1" } } },
		answers: {}, gateway: [200, { baseUrl: "https://gate.test/v1", models: [served("chat"), served("other")] }],
	},
	offline: { offline: true, answers: {} },
};

const directory = mkdtempSync(join(tmpdir(), "catalog-parity-"));
const preload = new URL("./catalog-preload.mjs", import.meta.url).href;

async function run(name, test, native) {
	const agent = mkdtempSync(join(directory, "agent-"));
	const requests = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url, "http://local");
		requests.push([url.pathname + url.search, request.headers.accept, request.headers["if-none-match"], request.headers.authorization,
			request.headers["user-agent"]?.replace(/\(.*\)/, "()").replace(/^undici$/, "") || null]);
		if (url.pathname.endsWith("/v1/config") || url.pathname.endsWith("/v1/oauth/token")) {
			let form = "";
			request.on("data", (chunk) => { form += chunk; });
			request.on("end", () => {
				if (form) requests.at(-1).push([...new URLSearchParams(form)].sort());
				const [status, body] = (url.pathname.endsWith("/v1/config") ? test.gateway : test.tokens) ?? [404, {}];
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			});
			return;
		}
		const id = url.pathname.match(/^\/api\/models\/providers\/(.*)$/)?.[1];
		const [status, body, headers] = (id === undefined ? test.user : test.answers[id]) ?? [404, {}];
		response.writeHead(status, { "content-type": "application/json", ...headers });
		response.end(status === 304 ? undefined : JSON.stringify(body));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = `http://127.0.0.1:${server.address().port}`;
	writeFileSync(join(agent, "auth.json"), JSON.stringify(test.credentials ?? Object.fromEntries(Object.entries(test.keys ?? keys).map(([id, key]) => [id, { type: "api_key", key }]))));
	const config = JSON.parse(JSON.stringify(test.config ?? { providers: {} }).replaceAll("ADDRESS", address));
	// The preload sends Pi's requests to openrouter.ai here; the port reads the address from models.json.
	if (!test.credentials && (test.keys ?? keys).openrouter && native) config.providers = { ...config.providers, openrouter: { baseUrl: `${address}/openrouter/api/v1` } };
	writeFileSync(join(agent, "models.json"), JSON.stringify(config));
	const store = join(agent, "models-store.json");
	if (test.store) writeFileSync(store, JSON.stringify(test.store));
	const [command, ...before] = native ? [candidate] : ["node", "--import", preload, `${root}/packages/coding-agent/dist/cli.js`];
	const child = spawn(command, [...before, "--mode", "rpc", "--no-session", "--no-extensions", ...(test.offline ? ["--offline"] : [])], {
		cwd: agent, stdio: ["pipe", "pipe", "inherit"],
		env: { PATH: process.env.PATH, HOME: agent, PI_CODING_AGENT_DIR: agent, PI_PACKAGE_DIR: `${root}/packages/coding-agent`, PI_RATTLE_CATALOG_URL: address },
	});
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk; });
	const wait = async (ready, text) => {
		for (let i = 0; i < 1500; i++) {
			if (ready()) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`${name}: ${native ? "the port" : "Pi"} did not ${text}`);
	};
	let settled = -1;
	let since = Date.now();
	// The refresh is over once neither requests nor the file change any more.
	await wait(() => {
		const state = requests.length + (existsSync(store) ? readFileSync(store, "utf8").length : 0);
		if (state !== settled) [settled, since] = [state, Date.now()];
		return Date.now() - since > (requests.length > 0 ? 1000 : 3000);
	}, "settle");
	child.stdin.write(`${JSON.stringify({ id: "m", type: "get_available_models" })}\n`);
	await wait(() => output.includes('"id":"m"') && output.endsWith("\n"), "answer");
	child.stdin.end();
	await new Promise((resolve) => child.on("close", resolve));
	server.close();
	const text = (value) => value.replaceAll(address, "ADDRESS").replaceAll("ADDRESS/openrouter/api/v1", "https://openrouter.ai/api/v1");
	const response = JSON.parse(output.split("\n").find((line) => line.includes('"id":"m"')));
	const kept = existsSync(store) ? JSON.parse(text(readFileSync(store, "utf8"))) : {};
	for (const entry of Object.values(kept)) if (entry.checkedAt > 1000) entry.checkedAt = Date.now() - entry.checkedAt < 60000 ? "now" : entry.checkedAt;
	const credentials = JSON.parse(readFileSync(join(agent, "auth.json"), "utf8"));
	for (const entry of Object.values(credentials)) if (entry.expires > 1e12 && entry.expires < 5e12) entry.expires = Math.abs(entry.expires - Date.now() - 3540000) < 60000 ? "soon" : entry.expires;
	return { credentials, requests: requests.map((request) => JSON.stringify(request)).sort(), kept, models: JSON.parse(text(JSON.stringify(response.data.models))) };
}

try {
	for (const [name, test] of Object.entries(cases)) {
		const [expected, actual] = [await run(name, test, false), await run(name, test, true)];
		assert.deepEqual(actual.requests, expected.requests, name);
		assert.deepEqual(actual.kept, expected.kept, name);
		assert.deepEqual(actual.credentials, expected.credentials, name);
		assert.deepEqual(actual.models.map((model) => `${model.provider}/${model.id}`), expected.models
			// The port knows Mistral's models but cannot use them.
			.filter((model) => model.provider !== "mistral").map((model) => `${model.provider}/${model.id}`), name);
		// The port's OpenRouter models have the address of the local server.
		for (const model of [...actual.models, ...expected.models]) if (model.provider === "openrouter") delete model.baseUrl;
		for (const model of actual.models) {
			assert.deepEqual(model, expected.models.find((known) => known.provider === model.provider && known.id === model.id), name);
		}
		console.log(`Model lists matched: ${name} (${actual.requests.length} requests, ${actual.models.length} models)`);
	}
} finally {
	rmSync(directory, { recursive: true, force: true });
}
