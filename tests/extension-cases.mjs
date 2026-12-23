/** What `extension-parity.mjs` runs. */
const log = `const note = (...values) => console.error(values.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" "));`;
const every = `["session_start","session_shutdown","input","before_agent_start","agent_start","agent_end","agent_settled","turn_start","turn_end","message_start","message_end","tool_call","tool_result","tool_execution_start","tool_execution_update","tool_execution_end","context","model_select","thinking_level_select","session_before_compact","session_compact","session_before_tree","session_tree","user_bash","before_provider_request","after_provider_response","resources_discover"]`;

export const cases = [
    { name: "all events of a prompt with a tool", replies: [[["read", { path: "a.txt" }]], "done"], files: { "a.txt": "hello\n" }, args: ["look"],
        extension: `${log} export default (pi) => { for (const type of ${every}) pi.on(type, (event) => { note(type, Object.keys(event).filter((key) => event[key] !== undefined).sort().join(",")); }); };` },
    { name: "event payloads", replies: [[["bash", { command: "echo hi" }]], "done"], args: ["look"],
        extension: `${log} export default (pi) => { for (const type of ["session_start","session_shutdown","input","tool_call","tool_result","tool_execution_start","tool_execution_end","turn_start","turn_end","agent_end","agent_settled"]) pi.on(type, (event) => { note(event); }); };` },
    { name: "context", args: ["look"],
        extension: `${log} export default (pi) => { pi.on("agent_end", (event, ctx) => {
            note(ctx.mode, ctx.hasUI, ctx.cwd, ctx.model, ctx.isIdle(), ctx.hasPendingMessages(), ctx.getContextUsage() ?? "none", ctx.isProjectTrusted());
            note(ctx.sessionManager.getEntries().map((entry) => entry.type), ctx.sessionManager.getBranch().length, ctx.sessionManager.getSessionName() ?? "unnamed", ctx.sessionManager.getCwd());
            note(pi.getActiveTools(), pi.getAllTools().map(({ name }) => name), pi.getThinkingLevel(), pi.getCommands().filter(({ name }) => name !== "llama").map(({ name, source }) => name + source));
            note(ctx.modelRegistry.getAvailable().filter(({ provider }) => provider === "mock").map(({ id }) => id), ctx.getSystemPrompt().length);
        }); };` },
    { name: "a tool with updates and details", replies: [[["count", { to: 2 }]], "done"], args: ["go"],
        extension: `import { Type } from "typebox"; export default (pi) => { pi.registerTool({ name: "count", label: "Count", description: "Counts", parameters: Type.Object({ to: Type.Number() }),
            promptSnippet: "Count up", promptGuidelines: ["Count carefully."],
            async execute(id, params, signal, onUpdate, ctx) { for (let n = 1; n <= params.to; n++) { onUpdate({ content: [{ type: "text", text: String(n) }], details: { n } }); await new Promise((r) => setTimeout(r, 5)); }
                return { content: [{ type: "text", text: "counted in " + ctx.cwd }], details: { to: params.to } }; } }); };` },
    { name: "a tool that fails and one that is refused", replies: [[["boom", {}]], [["bash", { command: "rm -rf x" }]], "done"], args: ["go"],
        extension: `import { Type } from "typebox"; export default (pi) => { pi.registerTool({ name: "boom", label: "Boom", description: "Fails", parameters: Type.Object({}), async execute() { throw new Error("it broke"); } });
            pi.on("tool_call", (event) => { if (event.toolName === "bash") return { block: true, reason: "not allowed" }; }); };` },
    { name: "changed arguments, results and context", replies: [[["bash", { command: "echo one" }]], "done"], args: ["go"],
        extension: `export default (pi) => {
            pi.on("tool_call", (event) => { event.input.command = "echo two"; });
            pi.on("tool_result", (event) => ({ content: [...event.content, { type: "text", text: "added" }], details: { own: 1 } }));
            pi.on("context", (event) => ({ messages: [...event.messages, { role: "user", content: [{ type: "text", text: "last" }], timestamp: 1 }] }));
            pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + "\\nBe brief.", message: { customType: "hint", content: "a hint", display: true, details: { x: 1 } } }));
            pi.on("input", (event) => ({ action: "transform", text: event.text + " now" })); };` },
    { name: "message replacement", args: ["go"], replies: ["first answer"],
        extension: `export default (pi) => { pi.on("message_end", (event) => { if (event.message.role === "assistant") return { message: { ...event.message, content: [{ type: "text", text: "other" }] } }; }); };` },
    { name: "handled input", mode: "print", args: ["quit it", "go on"], extension: `export default (pi) => { pi.on("input", (event) => { if (event.text === "quit it") { console.log("handled"); return { action: "handled" }; } }); };` },
    { name: "failing handlers", args: ["go"], extension: `export default (pi) => { pi.on("agent_start", () => { throw new Error("start"); }); pi.on("context", () => { throw new Error("context"); }); pi.on("agent_end", async () => { throw "text"; }); };` },
    { name: "an extension that cannot load", args: ["go"], extension: `export default () => { throw new Error("no"); };` },
    { name: "an extension without a factory", args: ["go"], extension: `export const x = 1;` },
    { name: "provider hooks", replies: ["ok"], args: ["go"], extension: `${log} export default (pi) => {
            pi.on("before_provider_request", (event) => { note(Object.keys(event.payload).filter((key) => event.payload[key] !== undefined).sort()); return { ...event.payload, temperature: 0.5 }; });
            pi.on("before_provider_headers", (event) => { event.headers["x-test-own"] = "1"; });
            pi.on("after_provider_response", (event) => { note(event.status, event.headers["x-test-reply"]); }); };` },
    { name: "a provider of its own", args: ["--model", "own/tiny", "go"], extension: `export default (pi) => { pi.registerProvider("own", { baseUrl: "$BASE/v1", apiKey: "secret", api: "openai-completions", headers: { "x-test-provider": "own" },
            models: [{ id: "tiny", name: "Tiny", reasoning: false, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }] }); };` },
    { name: "flags", args: ["--loud", "--word", "x", "go"], extension: `${log} export default (pi) => { pi.registerFlag("loud", { type: "boolean", description: "Loud" }); pi.registerFlag("word", { type: "string", default: "d" }); pi.registerFlag("rest", { type: "string", default: "e" });
            pi.on("session_start", () => note(pi.getFlag("loud"), pi.getFlag("word"), pi.getFlag("rest"))); };` },
    { name: "an unknown flag", args: ["--nope", "go"], extension: `export default () => {};` },
    { name: "no prompt", args: [], extension: `${log} export default (pi) => { pi.on("session_start", () => note("started")); pi.on("session_shutdown", () => note("ended")); };` },
    { name: "commands in a run", args: ["/greet you"], extension: `${log} export default (pi) => { pi.registerCommand("greet", { description: "Greets", handler: async (args, ctx) => { note("args", args, ctx.isIdle()); pi.sendMessage({ customType: "greeting", content: "hi " + args, display: true }); } }); };` },
    { name: "queued messages", args: ["go"], replies: [[["bash", { command: "true" }]], "a", "b", "c"], extension: `export default (pi) => { let sent = false; pi.on("tool_result", () => { if (sent) return; sent = true;
            pi.sendUserMessage("steer", { deliverAs: "steer" }); pi.sendUserMessage("later", { deliverAs: "followUp" }); pi.sendMessage({ customType: "next", content: "n", display: false }, { deliverAs: "nextTurn" }); }); };` },
    { name: "session changes", args: ["go"], extension: `${log} export default (pi) => { pi.on("agent_end", async (event, ctx) => { pi.setSessionName("Named"); note(pi.getSessionName()); pi.appendEntry("own", { a: 1 }); pi.setThinkingLevel("high"); note(pi.getThinkingLevel());
            note(await pi.setModel(ctx.modelRegistry.find("mock", "other")), ctx.model.id, pi.getThinkingLevel()); pi.setLabel(ctx.sessionManager.getLeafId(), "mark"); }); };` },
    { name: "tools chosen by an extension", args: ["go"], extension: `${log} export default (pi) => { pi.on("session_start", () => { pi.setActiveTools(["read", "ls"]); note(pi.getActiveTools()); }); };` },
    { name: "exec", args: ["go"], extension: `${log} export default (pi) => { pi.on("agent_start", async (event, ctx) => { note(await pi.exec("sh", ["-c", "echo out; echo err >&2; exit 3"])); note(await pi.exec("sleep", ["5"], { timeout: 50 })); }); };` },
    { name: "an event bus between extensions", args: ["go"], extension: [`${log} export default (pi) => { pi.events.on("ping", (data) => { note("got", data); pi.events.emit("pong", 2); }); };`,
        `${log} export default (pi) => { pi.events.on("pong", (data) => note("pong", data)); pi.on("agent_start", () => pi.events.emit("ping", { n: 1 })); };`] },
    { name: "compaction by an extension", mode: "rpc", replies: ["one", "two"], steps: [{ type: "prompt", message: "a" }, { until: { type: "agent_settled" } }, { type: "prompt", message: "b" }, { until: { type: "agent_settled" } }, { type: "compact", customInstructions: "short" }, { type: "get_entries" }],
        settings: { compaction: { keepRecentTokens: 1 } }, extension: `${log} export default (pi) => { pi.on("session_before_compact", (event) => { note(Object.keys(event).sort(), Object.keys(event.preparation).sort(), event.customInstructions, event.reason, event.branchEntries.length);
            return { compaction: { summary: "own summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: { own: true } } }; }); pi.on("session_compact", (event) => note(event.fromExtension, event.compactionEntry.summary)); };` },
    { name: "dialogs", mode: "rpc", steps: [{ type: "prompt", message: "/ask", quiet: true }, { method: "select", answer: { value: "b" } }, { method: "confirm", answer: { confirmed: true } }, { method: "input", answer: { value: "typed" } }, { method: "editor", answer: { cancelled: true } }, { until: { type: "extension_ui_request", method: "notify" } }, { type: "get_commands" }],
        extension: `export default (pi) => { pi.registerCommand("ask", { description: "Asks", handler: async (args, ctx) => { const got = [await ctx.ui.select("Pick", ["a", "b"]), await ctx.ui.confirm("Sure?", "Really"), await ctx.ui.input("Name", "you"), (await ctx.ui.editor("Edit", "text")) ?? "none"];
            ctx.ui.setStatus("s", "busy"); ctx.ui.setWidget("w", ["line"]); ctx.ui.setTitle("T"); ctx.ui.setEditorText("draft"); ctx.ui.notify(JSON.stringify(got), "warning"); } }); };` },
    { name: "session commands", mode: "rpc", steps: [{ type: "prompt", message: "a" }, { until: { type: "agent_settled" } }, { type: "prompt", message: "/fresh" }, { type: "get_state" }, { type: "get_messages" }],
        extension: `${log} export default (pi) => { note("loaded"); for (const type of ["session_start", "session_shutdown", "session_before_switch"]) pi.on(type, (event) => note(event));
            pi.registerCommand("fresh", { handler: async (args, ctx) => { await ctx.waitForIdle(); note(await ctx.newSession({ withSession: async (next) => { note(next.sessionManager.getEntries().length); await next.sendUserMessage("hello there"); } })); try { ctx.cwd; } catch (error) { note(error.message.slice(0, 30)); } } }); };` },
    { name: "tree commands", mode: "rpc", replies: ["one", "two", "summary"], steps: [{ type: "prompt", message: "a" }, { until: { type: "agent_settled" } }, { type: "prompt", message: "b" }, { until: { type: "agent_settled" } }, { type: "prompt", message: "/back" }, { type: "get_entries" }, { type: "get_messages" }],
        extension: `${log} export default (pi) => { for (const type of ["session_before_tree", "session_tree"]) pi.on(type, (event) => note(type, Object.keys(event).sort(), event.summaryEntry?.summary ?? ""));
            pi.registerCommand("back", { handler: async (args, ctx) => { const first = ctx.sessionManager.getEntries().find((entry) => entry.type === "message"); note(await ctx.navigateTree(first.id, { summarize: true })); } }); };` },
    ...[["nothing", [], {}, []], ["the command line", ["--no-extensions"], {}, []], ["the command line except one", ["--no-extensions", "--extension", "builtin:codemode"], {}, []], ["an unknown name", ["--extension", "builtin:other"], {}, []],
        ["the settings", [], { extensions: ["-builtin:codemode"] }, []], ["the settings of the project", ["--approve"], { extensions: ["!builtin:*"] }, ["+builtin:tool-search", "-extensions/a.ts"]]]
        .map(([name, args, settings, own]) => ({ name: `extensions turned off by ${name}`, args: [...args, "go"], settings,
            files: { ".pi/settings.json": JSON.stringify({ extensions: own }), ".pi/extensions/a.ts": `${log} export default () => note("a");`, ".pi/extensions/b.ts": `${log} export default () => note("b");` },
            extension: `${log} export default (pi) => { pi.on("session_start", () => { note(pi.getAllTools().map(({ name }) => name).sort()); }); };` })),
    // Of Pi's own examples, those that bring their own provider code or virtual models, which the port refuses, are left out,
    // and so are bash-spawn-hook.ts and titlebar-spinner.ts, whose number of updates depends on timing in Pi too.
    ...["hello.ts", "pirate.ts", "permission-gate.ts", "protected-paths.ts", "todo.ts", "tool-override.ts", "truncated-tool.ts", "dynamic-tools.ts", "structured-output.ts", "input-transform.ts", "inline-bash.ts", "claude-rules.ts", "custom-compaction.ts", "commands.ts", "event-bus.ts",
        "send-user-message.ts", "session-name.ts", "bookmark.ts", "status-line.ts", "git-checkpoint.ts", "prompt-customizer.ts", "system-prompt-header.ts", "message-renderer.ts", "provider-payload.ts", "entry-renderer.ts", "summarize.ts", "preset.ts", "ssh.ts", "trigger-compact.ts", "plan-mode",
        "subagent", "dynamic-resources", "question.ts", "questionnaire.ts", "model-status.ts", "notify.ts", "qna.ts", "handoff.ts", "tools.ts", "confirm-destructive.ts", "dirty-repo-guard.ts", "auto-commit-on-exit.ts", "file-trigger.ts", "reload-runtime.ts", "rpc-demo.ts", "shutdown-command.ts", "timed-confirm.ts",
        "widget-placement.ts", "working-indicator.ts", "minimal-mode.ts", "built-in-tool-renderer.ts", "custom-footer.ts", "custom-header.ts", "modal-editor.ts", "snake.ts", "tic-tac-toe.ts", "project-trust.ts", "github-issue-autocomplete.ts", "interactive-shell.ts", "debug-provider.ts"]
        .map((example) => ({ name: `example ${example}`, mode: "rpc", examples: [example], files: { "a.txt": "hello\n" }, replies: [[["read", { path: "a.txt" }]], [["bash", { command: "echo hi" }]], "done"],
            steps: [{ type: "get_commands" }, { type: "prompt", message: "look at a.txt" }, { until: { type: "agent_settled" } }, { type: "get_entries" }] })),
];
