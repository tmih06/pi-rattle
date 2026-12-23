#!/usr/bin/env node
// Checks that src/model_catalog.jsonl is Pi's built-in model list; --write updates it.
// When the list was made, then three lines for each provider, in Pi's order: what the provider is, then its chat models and its image and decision models.
import { readFileSync, writeFileSync } from "node:fs";

const root = process.env.PI_ROOT;
if (!root) throw new Error("PI_ROOT must name a built Pi checkout");
const catalog = await import(`${root}/packages/ai/dist/providers/all.js`);
const { defaultModelPerProvider } = await import(`${root}/packages/coding-agent/dist/core/model-resolver.js`);
const file = new URL("../src/model_catalog.jsonl", import.meta.url);

// Google AI Ultra signs in with Pi's own OAuth client. Only its public model list is wanted here.
const providers = [...catalog.builtinProviders(), catalog.googleAiUltraProvider({})];
const defaults = Object.keys(defaultModelPerProvider);

/** The environment variables that hold this provider's key and need nothing beside them, in order. */
async function keyVariables(provider) {
	const resolve = async (env, asked) => {
		try {
			return await provider.auth.apiKey?.resolve({
				ctx: { env: async (name) => (asked?.push(name), env[name]), fileExists: async () => false },
				signal: new AbortController().signal,
			});
		} catch {
			return undefined;
		}
	};
	const asked = [];
	await resolve({}, asked);
	const variables = [];
	for (const name of new Set(asked)) {
		const result = await resolve({ [name]: "key" });
		if (result?.auth.apiKey === "key" && !result.auth.headers && !result.env) variables.push(name);
	}
	return variables;
}

const lines = [String(catalog.getBuiltinModelDataGeneratedAt())];
for (const provider of providers) {
	const priority = defaults.indexOf(provider.id);
	lines.push(JSON.stringify({
		id: provider.id,
		name: provider.name,
		baseUrl: provider.baseUrl,
		keyName: provider.auth.apiKey?.name,
		env: await keyVariables(provider),
		oauth: provider.auth.oauth && {
			name: provider.auth.oauth.name,
			subscription: provider.auth.oauth.isSubscription,
			loginLabel: provider.auth.oauth.loginLabel,
		},
		...(priority >= 0 && { default: defaultModelPerProvider[provider.id], priority }),
	}));
	lines.push(JSON.stringify(provider.getModels()));
	lines.push(JSON.stringify(provider.getAllModels().filter(({ type }) => type && type !== "chat")));
}
const text = `${lines.join("\n")}\n`;
if (process.argv.includes("--write")) writeFileSync(file, text);
else if (readFileSync(file, "utf8") !== text) throw new Error("src/model_catalog.jsonl differs from Pi's built-in models");
console.log(`${providers.length} providers match Pi's built-in model list`);
