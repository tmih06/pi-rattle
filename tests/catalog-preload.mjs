// Loaded into Pi: sends its requests for model lists to the server at PI_RATTLE_CATALOG_URL, as the port does by itself.
// Pi installs a fetch of its own, which stays behind this one.
let real = globalThis.fetch;
const routed = (input, init) => {
	const url = new URL(String(input instanceof Request ? input.url : input));
	const path = url.host === "pi.dev" ? url.pathname + url.search : url.host === "openrouter.ai" ? `/openrouter${url.pathname}`
		: url.host === "radius.pi.dev" ? `/radius${url.pathname}${url.search}` : undefined;
	return path === undefined ? real(input, init) : real(process.env.PI_RATTLE_CATALOG_URL + path, init);
};
Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => routed, set: (next) => { if (next !== routed) real = next; } });
