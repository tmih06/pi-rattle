// Runs scripts that use `models` in the release binary and in Pi: listing models, decisions and images over each of the
// ported APIs, with good, odd and failing answers. Compares the requests and what the model reads back. PI_ROOT names a
// built checkout of Pi and PI_CANDIDATE the binary.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const piRoot = await realpath(process.env.PI_ROOT ?? "../pi");
const candidate = await realpath(process.env.PI_CANDIDATE ?? "build/pi");
const scenarios = [];
const add = (code, ...replies) => scenarios.push({ code, replies });

const image = (type = "image/png") => `{ type: "image", data: "aGk=", mimeType: "${type}" }`;
const questions = `{
    kind: { type: "choice", instructions: "Which?", criteria: { bug: "A defect", idea: "", "7": "Seven" } },
    risk: { type: "score", instructions: "How risky?", criteria: ["none", "some", "much"] },
    urgent: { type: "bool", instructions: "Is it urgent?", criteria: { true: "Now", false: "" } },
}`;
const classify = (provider, id, images = "") => `const model = await models.getModelOfType("classifier", ${JSON.stringify(provider)}, ${JSON.stringify(id)});
    return await models.classify(model, { state: { title: "Crash ü", tags: ["a"] }, ${images ? `images: [${images}],` : ""} questions: ${questions} });`;
const answers = {
    kind: { type: "choice", choice: "bug", probabilities: { bug: 0.75, idea: 0.2, 7: 0.05 }, confidence: 0.7 },
    risk: { type: "score", score: 1.5, confidence: 0.5 },
    urgent: { type: "noul", noul: 0.125 },
};
const usage = { input_tokens: 1234, output_tokens: 5, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 30 } };
const good = { body: { id: "resp-1", answers, usage } };
const failures = [
    { status: 400, body: { error: { message: "Bad questions" } } },
    { status: 401, text: "" },
    { status: 400, text: "x".repeat(4100) },
    { text: "not json" },
    { body: [] },
    { body: { answers: {} } },
    { body: { answers: { ...answers, kind: { type: "score" } } } },
    { body: { answers: { ...answers, kind: { ...answers.kind, probabilities: [] } } } },
    { body: { answers: { ...answers, risk: { type: "score", score: "1" } }, usage } },
    { body: { answers: { ...answers, urgent: { type: "bool", noul: 1 } } } },
    { status: 429, headers: { "retry-after": "100" }, body: {} },
];

add(`const pick = (list) => list.map(({ provider, id, type, api }) => [provider, id, type, api]);
    const all = await models.getModelsOfType("image"); const usable = await models.getAvailableOfType("classifier");
    return { images: pick(all), usable: pick(usable), mine: await models.getAvailableOfType("image", "mine"), own: await models.getModelOfType("classifier", "mine", "judge"),
        none: await models.getModelOfType("image", "openrouter", "nothing") };`);
add(`return await Promise.allSettled([models.getModelsOfType("video"), models.classify("x", {}), models.classify(undefined), models.generateImages({ provider: "typesafe", id: "jev-latest" }, {}),
    models.classify({ provider: "typesafe", id: "jev-latest" }, { state: [] })]).then((all) => all.map(({ reason }) => String(reason)));`);
add(classify("typesafe", "jev-latest"), good);
add(classify("typesafe", "jev-latest", image() + "," + image("image/jpeg")), { body: { answers } });
add(classify("typesafe", "jev-latest", image("image/webp")));
add(classify("typesafe", "jev-latest"), { status: 503, headers: { "retry-after-ms": "1" }, body: {} }, good);
for (const reply of failures) add(classify("typesafe", "jev-latest"), reply);
const routed = "typesafe/jev-1.13";
add(classify("openrouter", routed), { body: { ...good.body, usage: { ...usage, cost: 0.25, is_byok: false } } });
add(classify("openrouter", routed), { body: { ...good.body, usage: { ...usage, cost: 0.25, is_byok: true, cost_details: { upstream_inference_cost: null, upstream_inference_prompt_cost: 1, upstream_inference_completions_cost: 2 } } } });
const cloudflare = (result) => ({ body: { success: true, result } });
add(classify("cloudflare-workers-ai", "@cf/cloudflare/clef"), cloudflare(good.body));
add(classify("cloudflare-workers-ai", "@cf/cloudflare/clef", image() + "," + image("image/webp")), cloudflare({ state: "Completed", result: good.body }));
add(classify("cloudflare-workers-ai", "@cf/cloudflare/clef", Array(5).fill(image()).join(",")));
add(classify("cloudflare-workers-ai", "@cf/cloudflare/clef", image("image/gif")));
for (const body of [{ success: false, errors: [{ message: "one" }, {}, { message: "two" }] }, { success: false }, { success: true, result: { state: "Queued" } }, { success: true, result: {} },
    { success: true, result: { state: "Completed" } }, { success: true }]) add(classify("cloudflare-workers-ai", "@cf/cloudflare/clef"), { body });
const decided = [
    { name: "kind", type: "choice", choice: "idea", probabilities: [{ value: "idea", probability: 1 }, { value: "bug", probability: 0 }], confidence: 1 },
    { name: "risk", type: "score", score: 0, confidence: 0.25 }, { name: "urgent", type: "predicate", probability: 0.5 },
];
add(classify("openai", "gpt-6-luna"), { body: { answers: decided, usage: { ...usage, input_tokens: 300000 } } });
add(classify("openai", "gpt-6-luna", image()), { body: { answers: [...decided, { ...decided[2], probability: 1 }] } });
for (const reply of [{ status: 504, text: "<html>" }, { status: 400, body: { error: {} } }, { body: { answers: decided.slice(1), usage } }, { body: { answers: [{ name: "kind", type: "refusal" }] } },
    { body: { answers: [{ ...decided[0], probabilities: [{}] }] } }, { body: { answers: "x" } }]) add(classify("openai", "gpt-6-luna"), reply);
add(classify("mine", "judge", image()), good);
const piUsage = { input: 10, output: 5, cacheRead: 3, cost: { input: 1, output: 2, total: 3 } };
const certain = { ...answers, urgent: { type: "bool", probability: 0.25 } };
add(classify("gate", "judge", image()), { body: { answers: certain, responseId: "r-1", usage: piUsage } });
for (const body of [{ answers: certain, usage: { input: 1000000, reasoning: 3, totalTokens: 7 } }, { answers: certain, usage: { cost: { total: 2, totalFromProvider: true } } }, { answers: certain, usage: {} },
    { answers: {} }, { answers: { ...certain, kind: 3 } }, { answers: { ...certain, kind: { ...certain.kind, choice: "none" } } }, { answers: { ...certain, kind: { ...certain.kind, probabilities: { odd: 1 } } } },
    { answers: { ...certain, kind: { ...certain.kind, probabilities: { bug: 1.5 } } } }, { answers: { ...certain, kind: { ...certain.kind, probabilities: [] } } }, { answers: { ...certain, risk: { ...certain.risk, score: 3 } } },
    { answers: { ...certain, risk: { type: "score", score: 1 } } }, { answers: { ...certain, urgent: answers.urgent } }, { answers: [] }, 7]) add(classify("gate", "judge"), { body });
add(classify("gate", "judge"), { status: 402, body: { error: { message: "Out of credit", code: "no_credit" } } });
add(classify("gate", "blind", image()));
add(classify("mine", "blind", image()));

const draw = (provider, id, input = '{ type: "text", text: " Draw " }, { type: "text", text: "a cat" }', options = "") => `const model = await models.getModelOfType("image", ${JSON.stringify(provider)}, ${JSON.stringify(id)});
    const result = await models.generateImages(model, { input: [${input}] }${options ? `, ${options}` : ""}); return result;`;
const url = "data:image/png;base64,aGk=";
const drawn = { prompt_tokens: 50, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 5 }, completion_tokens_details: { image_tokens: 900, reasoning_tokens: 7 }, total_tokens: 2000 };
const chat = "google/gemini-2.5-flash-image";
const message = (value, rest = {}) => ({ body: { id: "gen-1", choices: [{ message: value, finish_reason: "stop", ...rest }], usage: drawn } });
add(draw("openrouter", chat, undefined, '{ aspectRatio: "1:1", size: "2K" }'), message({ content: "Here", images: [{ image_url: { url } }, { image_url: url }, {}, { image_url: "https://x" }] }));
add(draw("openrouter", chat, `{ type: "text", text: "Like this" }, ${image()}`), message({ content: "" }));
for (const reply of [message({}, { finish_reason: "length", native_finish_reason: "MAX" }), message({}, { error: { code: 502 } }), { body: { error: { message: " No " } } }, { body: {} }, { body: 3 },
    { status: 500, body: {} }]) add(draw("openrouter", chat), reply);
add(draw("mine", "painter", `{ type: "text", text: "a" }, ${image()}`, '{ size: "1K" }'), { body: { data: [{ b64_json: "aGk=", media_type: "image/webp" }, {}, { b64_json: url }], usage: { ...drawn, cost: 0.5 } } });
add(draw("mine", "painter", image()));
for (const body of [{ data: [] }, { data: [{ b64_json: "aGk=" }] }, { data: [{}] }, { error: { code: "quota" }, data: [], usage: drawn }]) add(draw("mine", "painter"), { body });
add(draw("gate", "painter", `{ type: "text", text: "a" }, ${image()}`, '{ size: "1K", aspectRatio: "1:1" }'), { body: { output: [{ type: "text", text: "Here" }, { type: "image", data: "aGk=", mimeType: "image/png", extra: 1 }], responseId: "r-2", usage: piUsage } });
for (const body of [{ output: [] }, { output: [{ type: "image", data: "", mimeType: "image/png" }] }, { output: [{ type: "text" }] }, { output: [3] }, { output: [{ type: "sound" }] }, {}, "x"]) add(draw("gate", "painter"), { body });
add(draw("gate", "painter"), { status: 500, body: {} }, { status: 500, body: {} }, { status: 500, body: {} });
add(`const model = await models.getModelOfType("classifier", "mine", "gone"); const { errorMessage, stopReason } = await models.classify(model, { state: {}, questions: ${questions} }); return [stopReason, errorMessage.replace(/\\d+$/, "PORT")];`);

async function run(command, prefix) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-rattle-media-")));
    const agent = join(root, "agent");
    await mkdir(agent);
    const requests = [];
    const results = [];
    let current = -1;
    let given = 0;
    const server = createServer(async (request, response) => {
        let text = "";
        for await (const chunk of request) text += chunk;
        const body = JSON.parse(text);
        if (body.stream) {
            if (current >= 0) results.push(body.messages.at(-1).content);
            current += 1;
            given = 0;
            const delta = current < scenarios.length ? { tool_calls: [{ index: 0, id: `call-${current}`, type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: scenarios[current].code }) } }] } : { content: "done" };
            response.writeHead(200, { "content-type": "text/event-stream" });
            for (const choice of [{ delta: { role: "assistant", ...delta } }, { delta: {}, finish_reason: delta.content ? "stop" : "tool_calls" }]) response.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
        }
        const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !/^(host|connection|accept.*|content-length|sec-fetch-mode)$/.test(name)));
        if (body.options?.sessionId) body.options.sessionId = "SESSION";
        requests.push({ scenario: current, url: request.url, headers, body });
        const reply = scenarios[current].replies[given++] ?? { status: 418, text: "unexpected request" };
        response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
        response.end(reply.text ?? JSON.stringify(reply.body));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const at = (path) => ({ baseUrl: origin + path, apiKey: "key" });
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
        fixture: { ...at("/v1"), api: "openai-completions", models: [{ id: "m" }] },
        typesafe: { ...at("/typesafe/"), headers: { "x-own": "1" }, classifierModelOverrides: { "jev-latest": { cost: { input: 2, output: 3 }, headers: { "x-model": "2" } } } },
        openrouter: at("/openrouter"), openai: at("/openai"), "cloudflare-workers-ai": at("/cloudflare"),
        gate: { oauth: "radius", baseUrl: `${origin}/v1` },
        mine: { ...at("/mine"), compat: { imageInput: "state-image-urls" }, models: [
            { id: "judge", type: "classifier", api: "typesafe-system-one", input: ["text", "image"], contextWindow: 1000, headers: { "x-judge": "yes" } },
            { id: "blind", type: "classifier", api: "typesafe-system-one", contextWindow: 1000 },
            { id: "gone", type: "classifier", api: "typesafe-system-one", contextWindow: 1000, baseUrl: "http://127.0.0.1:59999" },
            { id: "painter", name: "Painter", type: "image", api: "openrouter-images", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, imageOutput: 40 } },
        ] },
    } }));
    const priced = { input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, provider: "gate", baseUrl: `${origin}/gate/` };
    await writeFile(join(agent, "auth.json"), JSON.stringify({ gate: { type: "api_key", key: "key" } }));
    await writeFile(join(agent, "models-store.json"), JSON.stringify({ gate: { checkedAt: 5, source: origin, models: [
        { ...priced, id: "judge", name: "Judge", type: "classifier", api: "pi-decision", contextWindow: 1000 },
        { ...priced, id: "blind", name: "Blind", type: "classifier", api: "pi-decision", contextWindow: 1000, input: ["text"] },
        { ...priced, id: "painter", name: "Painter", type: "image", api: "pi-image", output: ["image", "text"] }] } }));
    const child = spawn(command, [...prefix, "--model", "fixture/m", "--tools", "codemode", "--no-session", "-p", "go"], { cwd: root, stdio: ["ignore", "ignore", "pipe"],
        env: { PATH: process.env.PATH, HOME: root, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, PI_PACKAGE_DIR: join(piRoot, "packages/coding-agent"), CLOUDFLARE_ACCOUNT_ID: "account" } });
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    await new Promise((resolve) => child.on("close", resolve));
    server.close();
    await rm(root, { recursive: true, force: true });
    const plain = (value) => JSON.parse(JSON.stringify(value).replaceAll(origin, "ORIGIN").replaceAll(root, "ROOT")
        .replace(/(\(linux; )[^;]+/g, "$1RUNTIME").replace(/(Wall time )[\d.]+/g, "$1N").replace(/(\\+"timestamp\\+": ?)\d+/g, "$1N").replace(/[\w-]+(\.(png|webp|jpg|txt))/g, "FILE$1"));
    return { requests: plain(requests), results: plain(results), errors };
}

const [pi, native] = await Promise.all([run(process.execPath, [join(piRoot, "packages/coding-agent/dist/cli.js")]), run(candidate, [])]);
assert.equal(pi.results.length, scenarios.length, pi.errors);
let differences = 0;
for (const [index, { code }] of scenarios.entries()) {
    const of = ({ requests, results }) => ({ requests: requests.filter(({ scenario }) => scenario === index), result: results[index] });
    try { assert.deepEqual(of(native), of(pi)); } catch (error) {
        differences += 1;
        if (differences <= Number(process.env.SHOW ?? 3)) console.error(`${code}\n${error.message}\n`);
    }
}
assert.equal(native.errors, pi.errors);
assert.equal(differences, 0, `${differences} of ${scenarios.length} scripts differ`);
console.log(`${scenarios.length} scripts with decision and image models match Pi`);
