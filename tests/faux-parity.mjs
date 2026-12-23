import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const pi = process.env.PI_ROOT ?? "../pi";
const { fauxProvider, fauxAssistantMessage } = await import(
    pathToFileURL(resolve(pi, "packages/ai/src/providers/faux.ts"))
);
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const first = fauxAssistantMessage("first", { timestamp: 1 });
const second = fauxAssistantMessage("second", { timestamp: 2 });
const third = fauxAssistantMessage("third", { timestamp: 3 });

for (const options of [{}, {
    provider: "fixture", settings: { images: { autoResize: false }, shellPath: "~/bin/../custom shell", shellCommandPrefix: "export A=B\n" },
    models: [{ id: "first", reasoning: true, contextWindow: 4096 }, { id: "second", name: "Second", input: ["text"] }],
}]) {
    const native = new NativeSimulation(binary, process.cwd());
    const upstream = fauxProvider({ ...options, api: "faux" });
    try {
        await native.hello();
        await native.request("init", options);
        assert.equal(await native.request("settings.getTransport"), "auto");
        assert.equal(await native.request("settings.getImageAutoResize"), options.settings === undefined);
        assert.equal(await native.request("settings.getShellCommandPrefix"), options.settings?.shellCommandPrefix ?? null);
        assert.equal(await native.request("settings.getShellPath"), options.settings ? resolve(homedir(), "custom shell") : null);
        assert.equal(await native.request("settings.setTransport", "sse"), "sse");
        await assert.rejects(native.request("settings.setTransport", "invalid"), /invalid transport/);
        assert.equal(await native.request("settings.getTransport"), "sse");
        assert.equal(await native.request("settings.getProjectTrusted"), true);
        assert.equal(await native.request("settings.setProjectTrusted", false), false);
        assert.equal(await native.request("settings.getProjectTrusted"), false);
        assert.equal(await native.request("settings.setProjectTrusted", true), true);
        assert.deepEqual(await native.request("settings.getQueueModes"), {
            steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
        });
        assert.equal(await native.request("session.setSteeringMode", ["all"]), "all");
        assert.deepEqual(await native.request("settings.getQueueModes"), {
            steeringMode: "all", followUpMode: "one-at-a-time",
        });
        const models = JSON.parse(JSON.stringify(upstream.models));
        assert.deepEqual(await native.request("models.list"), models);
        for (const model of models) {
            assert.deepEqual(await native.request("models.get", { provider: model.provider, id: model.id }), model);
        }
        assert.equal(await native.request("models.get", { id: "unknown" }), null);
        const provider = models[0].provider;
        assert.deepEqual(await native.request("models.getAuth", { provider }), {
            auth: { apiKey: "faux-key" }, source: "stored credential",
        });
        const external = {
            id: "custom-model", name: "Custom Model", api: "openai-completions", baseUrl: "http://localhost:0/v1",
        };
        const registered = await native.request("models.registerProvider", {
            provider: "custom", config: { apiKey: "custom-test-key", authHeader: true, models: [external] },
        });
        assert.deepEqual(registered.available.at(-1), { ...external, provider: "custom" });
        assert.deepEqual(await native.request("models.getAuth", { provider: "custom" }), {
            auth: { apiKey: "custom-test-key", headers: { Authorization: "Bearer custom-test-key" } }, source: "configured API key",
        });
        await assert.rejects(native.request("models.registerProvider", {
            provider: "custom", config: { models: [{ id: "broken" }] },
        }), /requires an API/);
        assert.deepEqual(await native.request("models.snapshot"), registered);
        const updated = await native.request("models.registerProvider", { provider: "custom", config: { name: "Updated" } });
        assert.equal(updated.providers.at(-1).name, "Updated");
        assert.deepEqual(updated.available, registered.available);
        assert.deepEqual((await native.request("models.unregisterProvider", "custom")).models, models);
        assert.equal(await native.request("models.getAuth", { provider: "custom" }), null);
        await native.request("models.registerProvider", { provider: "custom", config: {
            apiKey: "$FIXTURE_NATIVE_AUTH_KEY", authHeader: true,
            headers: { "X-Provider": "$FIXTURE_NATIVE_AUTH_HEADER", "X-Shared": "provider" },
            models: [{ ...external, headers: { "x-shared": "model" } }],
        } });
        const env = { FIXTURE_NATIVE_AUTH_KEY: "ambient", FIXTURE_NATIVE_AUTH_HEADER: "header" };
        assert.deepEqual(await native.request("models.getAuth", { provider: "custom", env }), {
            auth: { apiKey: "ambient", headers: { Authorization: "Bearer ambient", "X-Provider": "header", "X-Shared": "provider" } },
            source: "configured API key",
        });
        assert.deepEqual(await native.request("models.getAuth", {
            provider: "custom", model: { id: external.id }, apiKey: "explicit", env,
        }), {
            auth: { apiKey: "explicit", headers: { Authorization: "Bearer explicit", "X-Provider": "header", "x-shared": "model" } },
            source: "stored credential", env,
        });
        await native.request("models.unregisterProvider", "custom");
        const callbacks = [];
        native.callbacks.set(9101, (credential, env) => {
            callbacks.push([credential, env]);
            return { auth: { headers: { Authorization: `Bearer ${credential?.key ?? "ambient"}` } }, source: "fixture" };
        });
        native.callbacks.set(9102, (model, context, options) => ({ model, context, options }));
        await native.request("models.registerProvider", { provider: "custom", config: {
            models: [external], authCallback: 9101, streamCallback: 9102,
        } });
        const reference = { provider: "custom", id: external.id };
        assert.deepEqual(await native.request("models.getAuth", { provider: "custom", apiKey: "explicit", env }), {
            auth: { headers: { Authorization: "Bearer explicit" } }, source: "fixture",
        });
        await native.request("session.setModel", reference);
        const streamed = await native.request("models.streamFixture", {
            model: reference, context: { messages: [] },
            options: { apiKey: "explicit", env, headers: { "X-Custom": "header" } },
        });
        assert.deepEqual(streamed.options.headers, { Authorization: "Bearer explicit", "X-Custom": "header" });
        assert.deepEqual(callbacks, [
            [{ type: "api_key", key: "explicit", env }, env],
            [null, null],
            [{ type: "api_key", key: "explicit", env }, env],
        ]);
        native.callbacks.set(9101, () => ({
            auth: { apiKey: "fixture-resolved", baseUrl: "https://resolved.invalid/v1", headers: { "X-Custom": "provider" } },
            env: { LOCAL: "provider", SHARED: "provider" }, source: "fixture",
        }));
        const routed = await native.request("models.streamFixture", {
            model: reference, context: { messages: [] },
            options: { apiKey: "explicit", env: { SHARED: "request" }, headers: { "x-custom": "request" } },
        });
        assert.equal(routed.model.baseUrl, "https://resolved.invalid/v1");
        assert.equal(routed.options.apiKey, "explicit");
        assert.deepEqual(routed.options.env, { LOCAL: "provider", SHARED: "request" });
        assert.deepEqual(routed.options.headers, { "x-custom": "request" });
        assert.equal((await native.request("models.get", reference)).baseUrl, external.baseUrl);
        const requested = { ...external, ...reference, baseUrl: "https://request.invalid/v1" };
        const override = await native.request("models.streamFixture", { model: requested, context: { messages: [] } });
        assert.equal(override.model.baseUrl, "https://resolved.invalid/v1");
        native.callbacks.set(9101, () => ({ auth: { apiKey: "fixture-resolved" }, source: "fixture" }));
        const preserved = await native.request("models.streamFixture", { model: requested, context: { messages: [] } });
        assert.equal(preserved.model.baseUrl, requested.baseUrl);
        await native.request("session.setModel", models[0]);
        await native.request("models.unregisterProvider", "custom");
        await native.request("faux.setResponses", [third]);
        await assert.rejects(native.request("faux.setResponses", {}), /responses must be an array/);
        assert.equal(await native.request("faux.pending"), 1);
        await native.request("faux.setResponses", [first]);
        await native.request("faux.appendResponses", [second]);
        assert.equal(await native.request("faux.pending"), 2);
        assert.deepEqual(await native.request("faux.next"), first);
        assert.equal(await native.request("faux.pending"), 1);
        assert.deepEqual(await native.request("faux.next"), second);
        await assert.rejects(native.request("faux.next"), /No more faux responses queued/);
        assert.equal(await native.request("faux.pending"), 0);
        assert.equal(await native.request("faux.calls"), 3);

        let callbackArgs;
        let pending;
        const events = [];
        native.onEvent = (event) => events.push(event);
        native.callbacks.set(1, async (...args) => {
            callbackArgs = args;
            pending = await native.request("faux.pending");
            assert.equal(await native.request("session.setSteeringMode", ["one-at-a-time"]), "one-at-a-time");
            assert.deepEqual(await native.request("settings.getQueueModes"), {
                steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
            });
            return third;
        });
        await native.request("faux.setResponses", [{ callback: 1 }]);
        const prompt = native.request("session.prompt", ["describe", {
            images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==" }],
        }]);
        const snapshot = await prompt;
        assert.equal(pending, 0);
        const [context, streamOptions, state, model] = callbackArgs;
        assert.deepEqual(context.messages.at(-1).content, [
            { type: "text", text: "describe" },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==" },
        ]);
        assert.equal(streamOptions, null);
        assert.equal(state.callCount, 4);
        assert.deepEqual(model, models[0]);
        assert.deepEqual(snapshot.messages.at(-1).content, third.content);
        assert.equal(events[0].type, "agent_start");
        assert.equal(events.at(-1).type, "agent_settled");
        assert.deepEqual(events.filter(({ type }) => type === "message_update").map(({ assistantMessageEvent }) =>
            assistantMessageEvent.type), ["text_start", "text_delta", "text_end"]);
        assert.equal(events.find(({ assistantMessageEvent }) => assistantMessageEvent?.type === "text_delta")
            .assistantMessageEvent.delta, third.content[0].text);

        await native.request("faux.setResponses", [first, second]);
        const counts = [];
        native.onEvent = (event) => {
            if (event.type === "queue_update") counts.push(event.pendingMessageCount);
        };
        const active = native.request("session.prompt", ["one"]);
        const queued = native.request("session.prompt", ["two", { streamingBehavior: "followUp" }]);
        assert.deepEqual(await queued, { queued: true });
        assert.deepEqual((await active).messages.slice(-4).map(({ role }) => role),
            ["user", "assistant", "user", "assistant"]);
        assert.deepEqual(counts, [1, 0]);

        await native.request("faux.setResponses", [fauxAssistantMessage("x".repeat(2048))]);
        let abort;
        native.onEvent = (event) => {
            if (event.assistantMessageEvent?.type === "text_delta") abort ??= native.request("session.abort");
        };
        const aborted = await native.request("session.prompt", ["abort"]);
        await abort;
        assert.equal(aborted.messages.at(-1).stopReason, "aborted");
        assert.equal(aborted.messages.at(-1).content[0].text.length, 256);

        native.onEvent = () => {};
        native.callbacks.set(35, async () => {
            await native.request("session.abort");
            await native.request("session.addCustom", { draft: { customType: "startup", content: "after abort" } });
            return null;
        });
        await native.request("extension.setBeforeStartHook", 35);
        await native.request("faux.setResponses", [first]);
        const abortedStart = await native.request("session.prompt", ["abort during startup"]);
        assert.equal(abortedStart.pending, 1);
        assert.equal(abortedStart.messages.at(-2).content, "after abort");
        assert.equal(abortedStart.messages.at(-1).stopReason, "aborted");
        await native.request("extension.setBeforeStartHook", null);

        const transientError = fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed" });
        await native.request("session.applySettings", { retry: { enabled: false, maxRetries: 1, baseDelayMs: 0 } });
        await native.request("session.applySettings", { retry: { baseDelayMs: 0 } });
        await native.request("faux.setResponses", [transientError, second]);
        const failed = await native.request("session.prompt", ["without retry"]);
        assert.equal(failed.messages.at(-1).stopReason, "error");
        assert.equal(failed.pending, 1);
        await native.request("session.applySettings", { retry: { enabled: true } });
        await native.request("faux.setResponses", [transientError, second]);
        const retried = await native.request("session.prompt", ["with retry"]);
        assert.deepEqual(retried.messages.at(-1).content, second.content);

        const calls = ["first", "second"].map((id) => ({ type: "toolCall", id, name: "echo", arguments: { id } }));
        const toolEvents = [];
        native.onEvent = (event) => toolEvents.push(event);
        let notifySecond;
        const secondStarted = new Promise((resolve) => { notifySecond = resolve; });
        native.onTool = async (call, signal, update) => {
            assert.equal(signal.aborted, false);
            if (call.id === "first") await secondStarted;
            else notifySecond();
            const result = { content: [{ type: "text", text: call.id }] };
            update(result);
            return result;
        };
        await native.request("faux.setResponses", [fauxAssistantMessage(calls, { stopReason: "toolUse" }), third]);
        const tools = await native.request("session.prompt", ["run tools"]);
        assert.deepEqual(tools.messages.filter(({ role }) => role === "toolResult").map(({ toolCallId }) => toolCallId),
            ["first", "second"]);
        assert.equal(toolEvents.filter(({ type }) => type === "tool_execution_update").length, 2);
        assert.deepEqual(tools.messages.at(-1).content, third.content);
        await native.request("session.setToolLoadout", { tools: [{ name: "echo" }], systemPrompt: "before" });
        native.onTool = async () => {
            await native.request("session.setToolLoadout", { tools: [{ name: "next" }], systemPrompt: "after" });
            return { content: null };
        };
        native.callbacks.set(20, ({ messages }) => {
            assert.equal(messages[0].content, "before");
            assert.deepEqual(messages[0].toolsAdded, [{ name: "echo" }]);
            return fauxAssistantMessage(calls.slice(0, 1), { stopReason: "toolUse" });
        });
        native.callbacks.set(21, ({ messages }) => {
            assert.equal(messages[0].content, "after");
            assert.deepEqual(messages[0].toolsAdded, [{ name: "next" }]);
            assert.deepEqual(messages.at(-1).content, []);
            return third;
        });
        await native.request("faux.setResponses", [{ callback: 20 }, { callback: 21 }]);
        const refreshed = await native.request("session.prompt", ["refresh tools"]);
        assert.deepEqual(refreshed.messages.at(-1).content, third.content);
        native.callbacks.set(22, ({ type, message }) => {
            assert.equal(type, "message_end");
            return message.role === "assistant" ? { message: { ...message, content: null } } : null;
        });
        await native.request("extension.setMessageEndHook", [22, 32, 33]);
        native.callbacks.set(32, ({ message }) => message.role === "assistant"
            ? { message: { ...message, role: "user" } } : null);
        native.callbacks.set(33, ({ message }) => {
            if (message.role !== "assistant") return null;
            assert.equal(message.content, null);
            return { message };
        });
        await native.request("faux.setResponses", [third]);
        const replaced = await native.request("session.prompt", ["replace assistant"]);
        assert.deepEqual(replaced.messages.at(-1).content, []);
        assert.deepEqual(toolEvents.filter(({ type }) => type === "message_end").at(-1).message.content, []);
        assert.equal(toolEvents.findLast(({ type }) => type === "extension_error").error,
            "message_end handlers must return a message with the same role");
        await native.request("extension.setMessageEndHook", null);
        native.callbacks.set(23, ({ type, prompt }) => {
            assert.equal(type, "before_agent_start");
            assert.equal(prompt, "start hook");
            return { systemPrompt: "run override", messages: [{ customType: "fixture", content: "injected", display: true }] };
        });
        await native.request("extension.setBeforeStartHook", 23);
        native.callbacks.set(24, ({ messages }) => {
            assert.equal(messages[0].content, "run override");
            assert.deepEqual(messages.at(-1).content, [{ type: "text", text: "injected" }]);
            assert.equal(messages.at(-1).role, "user");
            return third;
        });
        await native.request("faux.setResponses", [{ callback: 24 }]);
        const started = await native.request("session.prompt", ["start hook"]);
        assert.equal(started.messages.at(-2).customType, "fixture");
        assert.equal(started.messages.at(-2).role, "custom");
        await native.request("extension.setBeforeStartHook", null);
        await native.request("session.setToolLoadout", {
            tools: [{ name: "echo" }], modelTools: [], missingTool: 25, turnStart: 27,
        });
        const starts = [];
        native.callbacks.set(27, ({ type, turnIndex, timestamp }) => {
            assert.equal(type, "turn_start");
            assert.ok(Number.isSafeInteger(timestamp));
            starts.push(turnIndex);
            return null;
        });
        native.callbacks.set(25, (name) => {
            assert.equal(name, "unavailable");
            return "Use echo instead";
        });
        native.onTool = () => ({ content: [{ type: "text", text: "echo executed" }] });
        native.callbacks.set(26, ({ messages }) => {
            assert.deepEqual(starts, [0]);
            assert.deepEqual(messages[0].toolsAdded, []);
            return fauxAssistantMessage([...calls.slice(0, 1),
                { type: "toolCall", id: "unknown", name: "unavailable", arguments: {} }], { stopReason: "toolUse" });
        });
        await native.request("faux.setResponses", [{ callback: 26 }, third]);
        const projected = await native.request("session.prompt", ["project tools"]);
        assert.deepEqual(starts, [0, 1]);
        assert.deepEqual(projected.messages.slice(-3, -1).map(({ content, isError }) => [content[0].text, isError]),
            [["echo executed", false], ["Use echo instead", true]]);
        await native.request("session.setToolLoadout", {
            tools: [{ name: "echo" }], beforeTool: [28, 29], afterTool: [30, 31],
        });
        native.callbacks.set(28, ({ input }) => ({ input: { ...input, updated: true } }));
        native.callbacks.set(29, ({ input }) => {
            assert.equal(input.updated, true);
            return null;
        });
        native.onTool = ({ arguments: args }) => {
            assert.equal(args.updated, true);
            return { content: [{ type: "text", text: "original" }], structuredContent: { stale: true } };
        };
        native.callbacks.set(30, () => ({
            content: [{ type: "text", text: "changed" }], isError: true,
        }));
        native.callbacks.set(31, ({ result, isError }) => {
            assert.equal(result.structuredContent, undefined);
            assert.equal(result.content[0].text, "changed");
            assert.equal(isError, true);
            return { isError: false, structuredContent: { updated: true } };
        });
        await native.request("faux.setResponses", [
            fauxAssistantMessage(calls.slice(0, 1), { stopReason: "toolUse" }), third,
        ]);
        const hooked = await native.request("session.prompt", ["ordered hooks"]);
        const result = hooked.messages.findLast(({ role }) => role === "toolResult");
        assert.equal(result.isError, false);
        assert.equal(result.content[0].text, "changed");
        assert.deepEqual(toolEvents.findLast(({ type }) => type === "tool_execution_end").result.structuredContent,
            { updated: true });
    } finally {
        await native.close();
    }
}
const work = await mkdtemp(join(tmpdir(), "pi-rattle-prompts-"));
const native = new NativeSimulation(binary, work);
try {
    const agentDir = join(work, "agent");
    const globalPrompts = join(agentDir, "prompts");
    const projectPrompts = join(work, ".pi", "prompts");
    const globalSkills = join(agentDir, "skills", "user-skill");
    const projectSkills = join(work, ".pi", "skills", "project-skill");
    const packageRoot = join(work, ".pi", "local-package");
    const packageSkills = join(packageRoot, "skills", "package-skill");
    const packagePrompts = join(packageRoot, "templates", "nested");
    await Promise.all([globalPrompts, projectPrompts, globalSkills, projectSkills, packageSkills, packagePrompts]
        .map((path) => mkdir(path, { recursive: true })));
    for (const [path, name] of [[globalSkills, "user-skill"], [projectSkills, "project-skill"], [packageSkills, "package-skill"]]) {
        await writeFile(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture\n---\n`);
    }
    await writeFile(join(work, ".pi", "settings.json"), JSON.stringify({ packages: ["./local-package"] }));
    await writeFile(join(work, "AGENTS.md"), "Project context");
    await writeFile(join(globalPrompts, "review.md"), "User review");
    await writeFile(join(projectPrompts, "review.md"), '---\ndescription: Project review\nargument-hint: "<target>"\n---\nReview $1');
    await writeFile(join(packagePrompts, "package-review.md"), "Package review");
    await writeFile(join(packagePrompts, "package-check.md"), "Package check");
    await writeFile(join(packagePrompts, "hidden-review.md"), "Excluded by manifest");
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
        pi: { skills: ["skills"], prompts: ["templates", "!hidden-*.md", "-templates/nested/package-check.md"] },
    }));
    await native.hello();
    await native.request("init", {});
    const options = { cwd: work, agentDir, noSkills: true };
    const explicitOnly = await native.request("resources.reload", {
        ...options, skillPaths: [globalSkills], noContextFiles: true,
    });
    assert.deepEqual(explicitOnly.skills.skills.map(({ name }) => name), ["user-skill"]);
    assert.deepEqual(explicitOnly.agentsFiles, []);
    const trusted = (await native.request("resources.reload", options)).prompts;
    assert.equal(trusted.prompts.length, 2);
    assert.equal(trusted.prompts[0].description, "Project review");
    assert.equal(trusted.prompts[0].argumentHint, "<target>");
    assert.equal(trusted.diagnostics[0].collision.loserPath, join(globalPrompts, "review.md"));
    assert.deepEqual(trusted.prompts[1].sourceInfo, {
        path: join(packagePrompts, "package-review.md"), source: "./local-package",
        scope: "project", origin: "package", baseDir: packageRoot,
    });
    const readNames = async (packageEntry) => {
        await writeFile(join(work, ".pi", "settings.json"), JSON.stringify({ packages: [packageEntry] }));
        const { prompts } = await native.request("resources.reload", options);
        return prompts.prompts.map(({ name }) => name);
    };
    const source = "./local-package";
    assert.deepEqual(await readNames({ source, prompts: ["templates/**/package-*.md"] }), ["review", "package-review"]);
    assert.deepEqual(await readNames({ source, prompts: [] }), ["review"]);
    assert.deepEqual(await readNames({ source, autoload: false }), ["review"]);
    assert.deepEqual(await readNames({
        source, autoload: false, prompts: ["!*.md", "+templates/nested/package-review.md"],
    }), ["review", "package-review"]);
    assert.deepEqual(await readNames({
        source, prompts: ["!*.md", "+templates/nested/package-review.md", "-templates/nested/package-review.md"],
    }), ["review"]);
    await readNames(source);
    assert.deepEqual((await native.request("resources.reload", { ...options, noPromptTemplates: true })).prompts.prompts, []);
    assert.equal((await native.request("prompt.expand", { text: "/review change", prompts: trusted.prompts })).text,
        "Review change");
    await native.request("settings.setProjectTrusted", false);
    const untrusted = (await native.request("resources.reload", options)).prompts;
    assert.deepEqual(untrusted.prompts.map(({ content }) => content), ["User review"]);
    const withSkills = { cwd: work, agentDir };
    const untrustedResources = await native.request("resources.reload", withSkills);
    assert.deepEqual(untrustedResources.skills.skills.map(({ name }) => name), ["user-skill"]);
    assert.deepEqual(untrustedResources.agentsFiles.map(({ content }) => content), ["Project context"]);
    assert.deepEqual(await native.request("resources.discoverSkills", withSkills), untrustedResources.skills);
    await native.request("settings.setProjectTrusted", true);
    await writeFile(join(work, ".pi", "settings.json"), JSON.stringify({
        packages: [source], prompts: ["-prompts/review.md"],
    }));
    const trustedResources = await native.request("resources.reload", withSkills);
    assert.deepEqual(trustedResources.skills.skills.map(({ name }) => name).sort(), ["package-skill", "project-skill", "user-skill"]);
    assert.deepEqual(trustedResources.prompts.prompts.map(({ content }) => content), ["User review", "Package review"]);
    await native.request("settings.setProjectTrusted", false);
    const revisedSettings = { prompts: ["-prompts/review.md"] };
    await writeFile(join(agentDir, "settings.json"), JSON.stringify(revisedSettings));
    const reloaded = await native.request("resources.reload", options);
    assert.deepEqual(reloaded.prompts, { prompts: [], diagnostics: [] });
    assert.deepEqual(reloaded.settings.globalSettings, revisedSettings);
    await native.request("settings.memory.init", { skills: ["other-skills"], prompts: [] });
    const memorySkills = join(agentDir, "other-skills");
    await mkdir(memorySkills);
    await writeFile(join(memorySkills, "SKILL.md"), "---\nname: memory-skill\ndescription: Memory fixture\n---\n");
    const inMemoryResources = await native.request("resources.reload", withSkills);
    assert.deepEqual(inMemoryResources.settings.globalSettings, { skills: ["other-skills"], prompts: [] });
    assert.deepEqual(inMemoryResources.prompts.prompts.map(({ content }) => content), ["User review"]);
    assert.deepEqual(inMemoryResources.skills.skills.map(({ name }) => name).sort(), ["memory-skill", "user-skill"]);
    assert.deepEqual(await native.request("resources.discoverSkills", withSkills), inMemoryResources.skills);
} finally {
    await native.close();
    await rm(work, { recursive: true, force: true });
}
const oauthWork = await mkdtemp(join(tmpdir(), "pi-rattle-oauth-"));
const authPath = join(oauthWork, "auth.json");
const oauthSessions = [new NativeSimulation(binary, oauthWork), new NativeSimulation(binary, oauthWork)];
try {
    const credentials = { type: "oauth", access: "fixture-expired", refresh: "fixture-original", expires: 0 };
    const fresh = { ...credentials, access: "fixture-fresh", refresh: "fixture-rotated", expires: Date.now() + 900_000 };
    const other = { type: "api_key", key: "fixture-stored", env: { FIXTURE_HEADER: "stored", FIXTURE_OTHER: "kept" } };
    await writeFile(authPath, JSON.stringify({ oauth: credentials, other }));
    let refreshes = 0;
    for (const native of oauthSessions) {
        await native.hello();
        await native.request("init", { authPath });
        native.callbacks.set(9201, (credential) => ({
            apiKey: credential.access, baseUrl: "https://enterprise.invalid/v1",
        }));
        native.callbacks.set(9202, (credential) => {
            assert.deepEqual(credential, credentials);
            refreshes++;
            return fresh;
        });
        const snapshot = await native.request("models.registerProvider", { provider: "oauth", config: {
            oauthAuth: 9201, oauthRefresh: 9202, api: "openai-completions", baseUrl: "https://fixture.invalid",
            authHeader: true, headers: { "X-Fixture": "provider" },
            streamCallback: 9204,
            models: [{ id: "oauth-model", headers: { "x-fixture": "model" } }],
        } });
        assert.deepEqual(snapshot.available.filter(({ provider }) => provider === "oauth").map(({ id }) => id), ["oauth-model"]);
        const withoutCredential = await native.request("models.registerProvider", { provider: "no-oauth", config: {
            oauthAuth: 9201, oauthRefresh: 9202, api: "openai-completions", baseUrl: "https://fixture.invalid",
            models: [{ id: "unavailable" }],
        } });
        assert.equal(withoutCredential.available.some(({ provider }) => provider === "no-oauth"), false);
    }
    assert.equal(refreshes, 0);
    const expected = { auth: {
        apiKey: "fixture-fresh", headers: { Authorization: "Bearer fixture-fresh", "X-Fixture": "provider" },
        baseUrl: "https://enterprise.invalid/v1",
    }, source: "OAuth" };
    assert.deepEqual(await Promise.all(oauthSessions.map((native) => native.request("models.getAuth", { provider: "oauth" }))),
        [expected, expected]);
    assert.equal(refreshes, 1);
    oauthSessions[0].callbacks.set(9204, (model, _context, options) => ({
        baseUrl: model.baseUrl, headers: options.headers, apiKey: options.apiKey,
    }));
    assert.deepEqual(await oauthSessions[0].request("models.streamFixture", {
        model: { provider: "oauth", id: "oauth-model" }, context: { messages: [] },
    }), { ...expected.auth, headers: { Authorization: "Bearer fixture-fresh", "x-fixture": "model" } });
    await oauthSessions[0].request("models.registerProvider", { provider: "other", config: {
        apiKey: "fixture-configured", headers: { "X-Fixture": "$FIXTURE_HEADER" },
    } });
    assert.deepEqual(await oauthSessions[0].request("models.getAuth", { provider: "other" }), {
        auth: { apiKey: other.key, headers: { "X-Fixture": "stored" } }, source: "stored credential", env: other.env,
    });
    const env = { FIXTURE_HEADER: "overridden" };
    assert.deepEqual(await oauthSessions[0].request("models.getAuth", { provider: "other", env }), {
        auth: { apiKey: other.key, headers: { "X-Fixture": "overridden" } },
        source: "stored credential", env: { ...other.env, ...env },
    });
    assert.deepEqual(await oauthSessions[0].request("models.getAuth", { provider: "other", apiKey: "fixture-override", env }), {
        auth: { apiKey: "fixture-override", headers: { "X-Fixture": "overridden" } }, source: "stored credential", env,
    });
    oauthSessions[0].callbacks.set(9203, (credential, env) => ({ credential, env }));
    await oauthSessions[0].request("models.registerProvider", { provider: "other", config: { authCallback: 9203 } });
    assert.deepEqual(await oauthSessions[0].request("models.getAuth", { provider: "other", env }), {
        credential: { ...other, env: { ...other.env, ...env } }, env,
    });
    assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { oauth: fresh, other });
    assert.equal((await stat(authPath)).mode & 0o777, 0o600);
    oauthSessions[0].callbacks.set(9205, (current) => {
        assert.equal(current, null);
        return { type: "api_key", key: "$FIXTURE_KEY", env: { FIXTURE_KEY: "fixture-key" } };
    });
    const stored = await oauthSessions[0].request("credentials.modify", { provider: "new", callback: 9205 });
    assert.equal(stored.key, "$FIXTURE_KEY");
    oauthSessions[1].callbacks.set(9205, (current) => {
        assert.deepEqual(current, stored);
        return null;
    });
    assert.deepEqual(await oauthSessions[1].request("credentials.modify", { provider: "new", callback: 9205 }), stored);
    assert.deepEqual(await oauthSessions[1].request("credentials.read", { provider: "new" }), { ...stored, key: "fixture-key" });
    assert.deepEqual(await oauthSessions[1].request("credentials.list"), [
        { providerId: "oauth", type: "oauth" }, { providerId: "other", type: "api_key" },
        { providerId: "new", type: "api_key" },
    ]);
    await oauthSessions[1].request("credentials.delete", { provider: "new" });
    assert.equal(await oauthSessions[0].request("credentials.read", { provider: "new" }), null);
    let markStarted;
    let finish;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const ready = new Promise((resolve) => { finish = resolve; });
    oauthSessions[0].callbacks.set(9205, async () => {
        markStarted();
        await ready;
        return stored;
    });
    const modifying = oauthSessions[0].request("credentials.modify", { provider: "new", callback: 9205 });
    await started;
    const reading = oauthSessions[0].request("credentials.read", { provider: "new" });
    finish();
    assert.deepEqual(await modifying, stored);
    assert.deepEqual(await reading, { ...stored, key: "fixture-key" });
    await oauthSessions[0].request("credentials.delete", { provider: "new" });
    oauthSessions[0].callbacks.set(9202, () => credentials);
    await assert.rejects(oauthSessions[0].request("models.getAuth", { provider: "oauth", minOAuthValidityMs: 1_800_000 }),
        /token that expires too soon/);
    assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { oauth: credentials, other });
} finally {
    await Promise.all(oauthSessions.map((native) => native.close()));
    await rm(oauthWork, { recursive: true, force: true });
}
const catalogWork = await mkdtemp(join(tmpdir(), "pi-rattle-catalog-"));
const catalogNative = new NativeSimulation(binary, catalogWork);
try {
    const modelsPath = join(catalogWork, "models.json");
    const writeCatalog = (id, provider = "fixture-catalog") => writeFile(modelsPath, JSON.stringify({ providers: {
        [provider]: { api: "openai-completions", baseUrl: "https://fixture.invalid/v1", apiKey: "offline-test", models: [{ id }] },
    } }));
    await writeCatalog("old");
    await catalogNative.hello();
    await catalogNative.request("init", { modelsPath });
    const get = (id, provider = "fixture-catalog") => catalogNative.request("models.get", { provider, id });
    assert.equal((await get("old")).id, "old");
    await catalogNative.request("models.registerProvider", { provider: "fixture-catalog", config: { name: "Override" } });
    await writeCatalog("new");
    assert.equal(await get("new"), null);
    let snapshot = await catalogNative.request("models.reload");
    assert.equal(await get("old"), null);
    assert.equal((await get("new")).id, "new");
    assert.equal(snapshot.providers.find(({ id }) => id === "fixture-catalog").name, "Override");
    assert.equal(snapshot.available.some(({ id }) => id === "new"), true);
    await writeFile(modelsPath, "{");
    await assert.rejects(catalogNative.request("models.reload"), /expected/);
    assert.deepEqual(await catalogNative.request("models.snapshot"), snapshot);
    snapshot = await catalogNative.request("models.unregisterProvider", "fixture-catalog");
    assert.equal(snapshot.available.some(({ id }) => id === "new"), true);
    await writeCatalog("replacement", "other-catalog");
    snapshot = await catalogNative.request("models.reload");
    assert.equal(await get("new"), null);
    assert.equal(snapshot.available.some(({ id }) => id === "replacement"), true);
} finally {
    await catalogNative.close();
    await rm(catalogWork, { recursive: true, force: true });
}
console.log("Faux fixtures: model registry and models.json hot reload, OAuth refresh and rotation, FIFO, callbacks, live deltas, queueing, abort, parallel tools, and local prompt discovery passed");
