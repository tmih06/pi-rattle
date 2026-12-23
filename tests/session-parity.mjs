import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const pi = process.env.PI_ROOT ?? "../pi";
const { fauxAssistantMessage } = await import(pathToFileURL(resolve(pi, "packages/ai/src/providers/faux.ts")));
const { SessionManager } = await import(pathToFileURL(resolve(pi, "packages/coding-agent/src/core/session-manager.ts")));
const { estimateTokens } = await import(pathToFileURL(resolve(pi, "packages/coding-agent/src/core/compaction/compaction.ts")));
const directory = mkdtempSync(join(tmpdir(), "pi-rattle-session-"));
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const path = join(directory, "session.jsonl");
async function useSession(check, options = {}) {
    const native = new NativeSimulation(binary, directory);
    try {
        await native.hello();
        await native.request("init", { models: [{ id: "first" }, { id: "second" }], ...options });
        return await check(native, await native.request("session.open", { path: options.path ?? path, leafId: options.leafId }));
    } finally {
        await native.close();
    }
}
async function addTurn(native, user, assistant) {
    await native.request("faux.setResponses", [fauxAssistantMessage(assistant)]);
    await native.request("session.prompt", [user]);
    return native.request("session.state");
}
try {
    const seededPath = join(directory, "seeded.jsonl");
    const seeded = await useSession(async (native) => {
        const question = { role: "user", content: "seeded question", timestamp: 1 };
        const answer = fauxAssistantMessage("seeded answer", { timestamp: 2 });
        await native.request("session.appendMessage", { entryId: "10000001", message: question });
        const state = await native.request("session.appendMessage", { entryId: "10000002", message: answer });
        assert.equal(state.entries.at(-1).parentId, "10000001");
        await assert.rejects(native.request("session.appendMessage", { entryId: "10000002", message: question }), /duplicate session entry ID/);
        assert.deepEqual(await native.request("session.state"), state);
        const refreshed = await native.request("session.refreshContext");
        assert.deepEqual(refreshed.messages, [question, answer]);
        assert.equal(refreshed.lastAssistantText, "seeded answer");
        const transient = { ...question, content: "edited agent context" };
        await native.request("session.replaceMessages", [transient, answer]);
        assert.deepEqual(await native.request("session.state"), state);
        native.callbacks.set(4, ({ messages }) => {
            assert.deepEqual(messages[0], transient);
            return fauxAssistantMessage("continued");
        });
        await native.request("faux.setResponses", [{ callback: 4 }]);
        const prompted = await native.request("session.prompt", ["continue"]);
        assert.equal(prompted.lastAssistantText, "continued");
        return prompted.session;
    }, { path: seededPath });
    await useSession((_native, opened) => assert.deepEqual(opened, seeded), { path: seededPath });
    await useSession(async (native, opened) => {
        assert.equal(opened.leafId, "10000001");
        assert.equal(opened.messages.length, 1);
        const named = await native.request("session.appendInfo", { entryId: "named", name: "Seeded branch" });
        assert.equal(named.entries.at(-1).parentId, "10000001");
        assert.equal(SessionManager.open(seededPath).getSessionName(), "Seeded branch");
    }, { path: seededPath, leafId: "10000001" });
    const metadataPath = join(directory, "metadata.jsonl");
    const metadata = await useSession(async (native) => {
        const add = (entryId, message) => native.request("session.appendMessage", { entryId, message });
        const answer = fauxAssistantMessage("raw answer");
        await add("a", { role: "user", content: "raw question", timestamp: 1 });
        await add("b", answer);
        const edited = await native.request("session.appendContextEdit", {
            entryId: "c", targetId: "b", replacement: { content: "edited answer" },
        });
        assert.deepEqual(edited.messages[1].content, [{ type: "text", text: "edited answer" }]);
        assert.deepEqual(edited.entries[1].message, answer);
        const state = await native.request("session.appendCompaction", {
            entryId: "d", summary: "checkpoint", firstKeptEntryId: "b", tokensBefore: 50,
        });
        assert.equal(state.entries.at(-1).firstKeptEntryId, "b");
        assert.deepEqual(state.messages.map(({ role }) => role), ["compactionSummary", "assistant"]);
        assert.deepEqual(state.messages[1].content, edited.messages[1].content);
        return state;
    }, { path: metadataPath });
    await useSession((_native, opened) => assert.deepEqual(opened, metadata), { path: metadataPath });
    const bashPath = join(directory, "bash.jsonl");
    await useSession(async (native) => {
        const command = 'printf "%s" "$PI_BASH_TEST"';
        const snapshot = await native.request("session.executeBash", { command, excludeFromContext: true });
        assert.equal(snapshot.result.output, "prefix");
        assert.equal(snapshot.messages.at(-1).command, command);
        assert.equal(snapshot.messages.at(-1).excludeFromContext, true);
        assert.deepEqual(SessionManager.open(bashPath).buildSessionContext().messages, snapshot.messages);
        const result = { output: "recorded", exitCode: 0, cancelled: false, truncated: false };
        const idle = await native.request("session.recordBashResult", { command: "idle", result });
        assert.equal(idle.pending, false);
        assert.equal(idle.messages.at(-1).output, result.output);
        native.callbacks.set(37, async () => {
            assert.deepEqual(await native.request("session.recordBashResult", { command: "during", result }), { pending: true });
            return fauxAssistantMessage("finished");
        });
        await native.request("faux.setResponses", [{ callback: 37 }]);
        const finished = await native.request("session.prompt", ["run"]);
        assert.deepEqual(finished.messages.slice(-3).map(({ role }) => role), ["user", "assistant", "bashExecution"]);
        assert.equal(finished.messages.at(-1).command, "during");
        assert.deepEqual(SessionManager.open(bashPath).buildSessionContext().messages, finished.messages);
    }, { path: bashPath, settings: {
        shellPath: "/bin/sh", shellCommandPrefix: "PI_BASH_TEST=prefix",
    } });
    await useSession(async (native) => {
        const getState = () => native.request("session.getModelState");
        const getThinkingLevels = () => native.request("settings.getAllModelThinkingLevels");
        assert.deepEqual(await getThinkingLevels(), {});
        await native.request("session.setModelThinkingLevel", { provider: "faux", id: "second", level: "low" });
        assert.deepEqual(await getThinkingLevels(), { "faux/second": "low" });
        await native.request("session.setScopedModels", [{ model: { provider: "faux", id: "second" } }]);
        const cycled = await native.request("session.cycleModel", { persist: true });
        assert.equal(cycled.model.id, "second");
        assert.equal(cycled.thinkingLevel, "low");
        assert.deepEqual(await native.request("settings.removeModelThinkingLevel", { provider: "faux", id: "second" }), {});
        assert.equal((await getState()).settings.modelThinkingLevels, undefined);
        assert.equal(cycled.isScoped, true);
        assert.equal(await native.request("session.cycleModel"), null);
        assert.equal((await getState()).settings.defaultModel, "second");
        const scoped = await native.request("session.setModel", { provider: "faux", id: "first", persist: true });
        assert.deepEqual(scoped.settings.enabledModels, ["faux/second", "faux/first"]);
        assert.equal((await native.request("session.cycleModel")).model.id, "second");
        const clamped = await native.request("session.setThinkingLevel", { level: "max", persist: true });
        assert.equal(clamped.thinkingLevel, "high");
        assert.equal(clamped.settings.defaultThinkingLevel, "max");
        const journal = await native.request("session.state");
        assert.equal(journal.entries.at(-1).thinkingLevel, "high");
        await native.request("session.setAgentModel", null);
        await assert.rejects(native.request("session.summarize"), /No model selected/);
        assert.deepEqual(await native.request("session.state"), journal);
    }, { path: join(directory, "model-selection.jsonl"), models: [{ id: "first" }, { id: "second", reasoning: true }],
        settings: { enabledModels: ["faux/second"] } });
    await useSession(async (native) => {
        const turn = await addTurn(native, "single question", "retained answer");
        await native.request("extension.setCompactionHooks", { session_before_compact: [1, 2, 3] });
        native.callbacks.set(1, ({ reason, preparation, branchEntries }) => {
            assert.equal(reason, "manual");
            assert.equal(preparation.isSplitTurn, true);
            assert.equal(preparation.turnPrefixMessages[0].content, "single question");
            assert.equal(preparation.firstKeptEntryId, turn.leafId);
            assert.deepEqual(branchEntries, turn.entries);
            return {
                compaction: { firstKeptEntryId: preparation.firstKeptEntryId, summary: "first checkpoint",
                    tokensBefore: preparation.tokensBefore, details: { source: "fixture" } },
            };
        });
        native.callbacks.set(2, () => null);
        native.callbacks.set(3, () => ({ compaction: { firstKeptEntryId: turn.leafId, summary: "fixture checkpoint",
            details: { source: "fixture" } } }));
        const summarized = await native.request("session.summarize");
        assert.equal(summarized.result.summary, "fixture checkpoint");
        assert.equal(summarized.calls, 1);
        assert.deepEqual(summarized.result.details, { source: "fixture" });
        assert.equal(summarized.session.entries.at(-1).fromHook, true);
        assert.equal(summarized.session.messages.at(-1).content[0].text, "retained answer");
        assert.equal(summarized.result.estimatedTokensAfter,
            summarized.session.messages.reduce((total, message) => total + estimateTokens(message), 0));
    }, { path: join(directory, "fixture-compaction.jsonl"), settings: { compaction: { keepRecentTokens: 1 } } });
    const original = await useSession(async (native, opened) => {
        assert.equal(opened.header.version, 3);
        assert.equal(opened.header.type, "session");
        assert.equal(opened.leafId, null);
        assert.deepEqual(opened.entries, []);
        const first = await addTurn(native, "first question", "first answer");
        const second = await addTurn(native, "discard this branch", "old branch");
        assert.equal(second.entries[3].parentId, first.leafId);
        return { first, second };
    });
    const compacted = await useSession(async (native, opened) => {
        assert.deepEqual(opened, original.second);
        const branched = await native.request("session.branch", { entryId: original.first.leafId });
        assert.deepEqual(branched.messages, original.first.messages);
        const { session: changed } = await native.request("session.setModel", { provider: "faux", id: "second" });
        assert.equal(changed.entries.at(-1).type, "model_change");
        assert.equal(changed.entries.at(-1).parentId, original.first.leafId);
        const second = await addTurn(native, "alternate question", "alternate answer");
        assert.equal(second.entries[6].parentId, changed.leafId);
        assert.equal(second.messages.at(-1).model, "second");
        const compacted = await native.request("session.compact", { summary: "first turn summarized", keep: 2, tokensBefore: 100 });
        assert.equal(compacted.entries.at(-1).type, "compaction");
        assert.equal(compacted.entries.at(-1).firstKeptEntryId, second.entries[6].id);
        assert.deepEqual(compacted.messages.map(({ role }) => role), ["system", "compactionSummary", "user", "assistant"]);
        assert.equal(compacted.messages[1].summary, "first turn summarized");
        return compacted;
    });
    await useSession((_native, opened) => assert.deepEqual(opened, compacted));
    const records = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(records, [compacted.header, ...compacted.entries]);
    const upstream = SessionManager.open(path).buildSessionProjection().messages;
    assert.deepEqual(upstream.map(({ role }) => role), compacted.messages.map(({ role }) => role));
    assert.equal(upstream[1].summary, compacted.messages[1].summary);
    assert.equal(upstream[1].timestamp, compacted.messages[1].timestamp);
    const forkPath = join(directory, "fork.jsonl");
    await useSession(async (native) => {
        await assert.rejects(native.request("session.fork", { path, entryId: original.first.leafId }),
            /could not create session file/);
        const forked = await native.request("session.fork", { path: forkPath, entryId: original.first.leafId });
        assert.notEqual(forked.header.id, compacted.header.id);
        assert.equal(forked.header.parentSession, path);
        assert.deepEqual(forked.entries, original.first.entries);
        assert.deepEqual(forked.messages, original.first.messages);
        await addTurn(native, "forked request", "forked answer");
    });
    assert.equal(SessionManager.open(forkPath).buildSessionProjection().messages.at(-1).content[0].text, "forked answer");
    assert.deepEqual(readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)), records);
    await useSession(async (native) => {
        let projected;
        native.callbacks.set(1, ({ messages }) => {
            projected = messages[1];
            return fauxAssistantMessage("continued");
        });
        await native.request("faux.setResponses", [{ callback: 1 }]);
        const result = await native.request("session.prompt", ["continue"]);
        assert.deepEqual(projected, {
            role: "user",
            content: [{
                type: "text",
                text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nfirst turn summarized\n</summary>",
            }],
            timestamp: upstream[1].timestamp,
        });
        assert.equal(result.session.messages.at(-1).content[0].text, "continued");
        assert.equal(result.session.messages.at(-1).model, "second");
    });
    await useSession(async (native) => {
        await addTurn(native, "older question", "older answer");
        const events = [];
        native.onEvent = (event) => events.push(event);
        native.callbacks.set(2, ({ messages }) => {
            assert.match(messages.at(-1).content[0].text, /\[User\]: older question/);
            assert.doesNotMatch(messages.at(-1).content[0].text, /latest question/);
            return fauxAssistantMessage("automatic summary");
        });
        const latest = fauxAssistantMessage("latest answer");
        latest.usage.totalTokens = 900;
        // The latest question is summarized by itself, since only its answer fits into what is kept.
        native.callbacks.set(3, ({ messages }) => {
            assert.match(messages.at(-1).content[0].text, /^# Conversation\n\[User\]: latest question\n\n# Instructions/);
            return fauxAssistantMessage("start of the turn");
        });
        await native.request("faux.setResponses", [latest, { callback: 2 }, { callback: 3 }]);
        const result = await native.request("session.prompt", ["latest question"]);
        assert.deepEqual(events.filter(({ type }) => type.startsWith("compaction_")).map(({ type, reason }) =>
            [type, reason]), [["compaction_start", "threshold"], ["compaction_end", "threshold"]]);
        assert.equal(result.session.entries.at(-1).summary,
            "automatic summary\n\n---\n\n**Turn Context (split turn):**\n\nstart of the turn");
        assert.equal(result.session.entries.at(-1).tokensBefore, 900);
        assert.equal(result.messages.at(-1).content[0].text, "latest answer");
    }, {
        path: join(directory, "threshold.jsonl"),
        models: [{ id: "small", contextWindow: 1000 }],
        settings: { compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 1 } },
    });
    const overflowPath = join(directory, "overflow.jsonl");
    await useSession(async (native) => {
        await addTurn(native, "older question", "older answer");
        const events = [];
        native.onEvent = (event) => events.push(event);
        await native.request("faux.setResponses", [
            fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
            fauxAssistantMessage("overflow summary"), fauxAssistantMessage("retried answer"),
        ]);
        const result = await native.request("session.prompt", ["retry this"]);
        assert.equal(result.messages.at(-1).content[0].text, "retried answer");
        assert.equal(result.messages.filter(({ role, content }) => role === "user" && content === "retry this").length, 1);
        const edit = result.session.entries.find(({ type }) => type === "context_edit");
        const failed = result.session.entries.find(({ id }) => id === edit.targetId);
        assert.equal(failed.message.errorMessage, "prompt is too long");
        assert.equal(edit.replacement, null);
        assert.equal(events.find(({ type }) => type === "compaction_end").willRetry, true);
    }, { path: overflowPath, settings: { compaction: { keepRecentTokens: 5 } } });
    const recovered = SessionManager.open(overflowPath).buildSessionProjection().messages;
    assert.equal(recovered.some(({ errorMessage }) => errorMessage === "prompt is too long"), false);
    assert.equal(recovered.at(-1).content[0].text, "retried answer");
    await useSession(async (native) => {
        await addTurn(native, "old request", "old answer");
        const turn = await addTurn(native, "recent request", "recent answer");
        await native.request("session.applySettings", {
            compaction: { keepRecentTokens: 5 },
            retry: { maxRetries: 1, baseDelayMs: 200 },
        });
        const events = [];
        native.onEvent = (event) => events.push(event);
        native.callbacks.set(4, () => ({
            auth: { apiKey: "fixture-key", baseUrl: "https://enterprise.invalid/v1" },
            env: { REGION: "fixture" },
        }));
        const { models: [current] } = await native.request("models.snapshot");
        await native.request("models.registerProvider", { provider: current.provider, config: { authCallback: 4 } });
        native.callbacks.set(3, ({ messages }, options, _state, model) => {
            assert.match(messages.at(-1).content[0].text, /Keep track of decisions/);
            assert.match(messages.at(-1).content[0].text, /old request/);
            assert.equal(model.baseUrl, "https://enterprise.invalid/v1");
            assert.equal(options.apiKey, "fixture-key");
            assert.deepEqual(options.env, { REGION: "fixture" });
            return fauxAssistantMessage("manual checkpoint");
        });
        const terminated = fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" });
        await native.request("faux.setResponses", [terminated, { callback: 3 }]);
        const compacted = await native.request("session.summarize", { instructions: "Keep track of decisions" });
        assert.equal(compacted.result.firstKeptEntryId, turn.entries.at(-2).id);
        assert.equal(compacted.result.summary, "manual checkpoint");
        assert.deepEqual(events.map(({ type, reason }) => [type, reason]), [
            ["compaction_start", "manual"],
            ["summarization_retry_scheduled", undefined],
            ["summarization_retry_attempt_start", "manual"],
            ["summarization_retry_finished", undefined],
            ["compaction_end", "manual"],
        ]);
        assert.deepEqual(events[1], {
            type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 1, delayMs: 200, errorMessage: "terminated",
        });
        await addTurn(native, "another request", "another answer");
        const before = await native.request("session.state");
        events.length = 0;
        await native.request("faux.setResponses", [fauxAssistantMessage("partial", { stopReason: "length" })]);
        await assert.rejects(native.request("session.summarize"), /generation hit the token cap/);
        assert.match(events.at(-1).errorMessage, /generation hit the token cap/);
        assert.deepEqual(await native.request("session.state"), before);
    }, { path: join(directory, "manual.jsonl") });
    await useSession(async (native) => {
        await addTurn(native, "old request", "old answer");
        const before = await addTurn(native, "recent request", "recent answer");
        let cancellation;
        const events = [];
        native.onEvent = (event) => {
            events.push(event);
            if (event.type === "summarization_retry_scheduled") cancellation = native.request("session.abort");
        };
        await native.request("faux.setResponses", [
            fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }),
            fauxAssistantMessage("must not be consumed"),
        ]);
        await assert.rejects(native.request("session.summarize"), /Compaction cancelled/);
        await cancellation;
        assert.equal(await native.request("faux.pending"), 1);
        assert.deepEqual(await native.request("session.state"), before);
        assert.deepEqual(events.map(({ type }) => type), [
            "compaction_start", "summarization_retry_scheduled", "summarization_retry_finished", "compaction_end",
        ]);
        assert.equal(events.at(-1).aborted, true);
    }, { path: join(directory, "abort-summary.jsonl"), settings: {
        compaction: { keepRecentTokens: 5 }, retry: { baseDelayMs: 30_000 },
    } });
} finally {
    rmSync(directory, { recursive: true, force: true });
}
console.log("Native sessions: JSONL resume, branch persistence, and compaction projection matched pinned Pi");
