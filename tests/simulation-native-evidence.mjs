const cases = new Map();

function certify(file, method, titles) {
    cases.set(file, { method, titles: titles && new Set(titles) });
}

const covered = [];

/** Credits single cases of a suite whose other cases rest on different native methods. */
function cover(file, method, titles) {
    covered.push({ file, method, titles: new Set(titles) });
}

/** The cases that `simulation-native-cases.ts` has its own bodies for, by the file in Pi's suite. */
export const nativeCases = new Map([
    ["regressions/extension-factory-cache.test.ts", ["caches extension modules for cached same-cwd loads but reruns factories", "clears the cache on resource loader reload", "keeps the cache scoped to one cwd"]],
    ["regressions/8423-extension-factory-failure.test.ts", ["discards runtime changes and disables the failed API", "does not discard a concurrently loaded factory's provider"]],
    ["regressions/2860-replaced-session-context.test.ts", ["rebinds before withSession, targets the replacement session, and invalidates stale pi/ctx",
        "supports withSession for fork", "supports withSession for switchSession"]],
    ["regressions/11264-pi-events-handler-errors.test.ts", ["reports a throwing handler to the extension error listener instead of stderr",
        "drops an error from a handler that fails after its session was disposed"]],
    ["regressions/7193-event-bus-lifecycle.test.ts", ["removes extension-owned event-bus listeners on reload and dispose"]],
    ["agent-session-runtime.test.ts", ["persists message_end assistant replacements to the session manager", "settles the active response before session replacement"]],
    ["regressions/8724-in-memory-fork-active-tool.test.ts", ["does not append the aborted turn to the replacement session"]],
    ["regressions/5661-uppercase-header-values.test.ts", ["keeps uppercase header strings as literals during startup migrations"]],
    ["agent-session-mcp.test.ts", ["declares tools tool_search loaded again on resume once their server connects",
        "%s restored tools when an extension sets the loadout before they register", "keeps restored tools when an extension deactivates only its own tool before they register",
        "keeps tools tool_search loaded after /reload when an extension deactivates only its own tool",
        "connects servers registered while extensions load", "connects and disconnects servers registered during the session",
        "prefers the mcp.json server over a registered %s", "rejects names another extension registered", "reports registered servers when no extension connects them",
        "activates another extension's codemode tool when it reaches other tools", "does not activate another extension's tool named codemode",
        "does not activate restored tools that register after the next prompt starts", "declares tools tool_search loaded again after /reload"]],
    ["regressions/6949-unavailable-scoped-model.test.ts", ["shows and removes an enabled model without a catalog entry",
        "passes unmatched settings patterns to the selector with one combined resolution", "opens when only a session-scoped model is unavailable", "does not clear a partial scope when an enabled model is unavailable"]],
    ["agent-session-tool-orchestration.test.ts", ["supports tools that call other tools under any name through the extension API",
        "answers the model's direct call of a tool it does not have with an active tool's directCallError", "registers codemode and tool_search inactive until they are named"]],
    ["agent-session-model-extension.test.ts", ["allows extension commands to inspect live system prompt options",
        "allows before_agent_start handlers to inject custom messages and modify the system prompt",
        "bindExtensions emits session_start and reload emits session_shutdown then session_start"]],
    ["agent-session-boundaries.test.ts", ["defers runs started by agent_settled handlers until every settled handler completes"]],
    ["regressions/3688-tree-cancel-compacting.test.ts", ["clears branch summary state when session_before_tree cancels navigation"]],
    ["regressions/6162-extension-active-tools-next-turn.test.ts", ["applies pi.setActiveTools before the next provider request in the same run",
        "reports the refreshed system prompt during the run", "preserves before_agent_start system prompt overrides when tools change mid-run"]],
    ["regressions/8409-aborted-tool-auth-setup.test.ts", ["ends the turn as aborted when auth setup sees an already-aborted signal"]],
    ["regressions/9221-reload-during-tool.test.ts", ["still reloads and replaces the runner when idle"]],
    ["regressions/9068-user-bash-fail-closed.test.ts", ["fails closed for %s when a handler returns an empty result"]],
    ["regressions/2791-fswatch-error-crash.test.ts", ["process should survive an error event on the theme FSWatcher"]],
    ["regressions/7829-invalid-settings-warning.test.ts", ["renders startup diagnostics inside the transcript"]],
    ["regressions/5943-session-start-notify.test.ts", ["renders loaded resources before restored messages without stale entries",
        "subscribes before replacement session_start handlers send user messages", "refreshes hideThinkingBlock before rebuilding chat during reload",
        "keeps the reload blocker focused until async reload completes", "renders replacement session state before session_start handlers can notify",
        "subscribes before replacement session_start handlers send messages", "runs the reload render hook before reload session_start handlers can notify"]],
    ["regressions/10285-mcp-tool-renderers.test.ts", ["renders calls to MCP tools that are not registered"]],
    ["regressions/7153-scoped-models-refresh.test.ts", ["renders cached models immediately and updates after background refresh", "cancels the background refresh when the selector closes"]],
    ["regressions/7443-model-command-cached-match.test.ts", ["matches the availability snapshot without starting a catalog refresh", "uses a caller-owned deadline only after a cache miss"]],
    ["regressions/7027-credential-refresh-hang.test.ts", ["does not hold login behind an older stalled network catalog refresh", "completes interactive login before its bounded background refresh",
        "selects $selected from the refreshed catalog $models", "reports an empty catalog only after refresh", "preserves a model selected during refresh", "bounds refresh to 15 seconds"]],
    ["regressions/11692-dispose-waits-for-oauth-refresh.test.ts", ["dispose waits until the rotated token from a background catalog refresh is saved",
        "dispose waits for a refresh started on a model runtime that session replacements retired", "a retired model runtime starts no new OAuth refresh",
        "a refresh waiting for the auth.json lock when its model runtime retires sends no token request", "a model runtime shared by every session stays usable after a replacement",
        "a login's catalog refresh cut off by a session replacement reports no timeout"]],
    ["regressions/7301-stalled-availability-refresh.test.ts", ["recovers without letting the stalled refresh overwrite the newer snapshot", "does not let a stale failure overwrite newer availability error state",
        "does not let a stale provider-scoped failure overwrite a newer availability pass"]],
    ["regressions/startup-session-rebind-duplicate-subscription.test.ts", ["does not subscribe from the stale startup rebind"]],
    ["agent-session-prompt.test.ts", ["preserves image attachments in the provider context", "uses the model selected by before_agent_start for image normalization"]],
    ["agent-session-tool-result-images.test.ts", ["passes image settings and the current model profile to tool result normalization"]],
    ["regressions/8261-subagent-project-trust.test.ts", ["skips per-call confirmation for trusted projects", "keeps confirmation for untrusted interactive projects"]],
]);
for (const [path, titles] of nativeCases) {
    const file = path.split("/").at(-1);
    const terminal = /^(2791|9068|7829|5943|6949|7153|7027|7301|7443|10285|11692|startup-session-rebind)/.test(file);
    cover(file, terminal ? "interactive.run" : "rpc.get_state", titles.flatMap((title) => title.includes("$selected") ? ["selects 'deepseek-v4.1-flash' from the refreshed catalog [ 'fast', 'deepseek-v4.1-flash' ]",
        "selects 'fast' from the refreshed catalog [ 'fast', 'powerful' ]"] : title.includes("%s") ? (terminal ? ["!pwd", "!!pwd"] : title.startsWith("prefers") ? ["my-docs", "my_docs"] : ["drops", "keeps"]).map((input) => title.replace("%s", input)) : [title]));
}

cover("agent-session-compaction.test.ts", "session.prompt", [
    "stops after one compact-and-retry when a second response is also truncated",
    "compacts successful overflow responses without retrying",
]);
cover("agent-session-compaction.test.ts", ["session.queueAgentMessage", "session.autoCompact"], [
    "resumes after threshold compaction when only agent-level queued messages exist",
]);
cover("agent-session-compaction.test.ts", ["session.prompt", "session.appendMessage", "session.appendCompaction"], [
    "checkpoints the replayed system state and folds summarized and retained system patches into it",
]);
cover("agent-session-compaction-model-overrides.test.ts", "session.summarize", [
    "captures model identity before awaiting summarization auth",
]);
cover("request-size-overflow.test.ts", "session.prompt", ["github-copilot", "opencode-go"].map((provider) =>
    `compacts an image-heavy history and retries after the real '${provider}' error`));
cover("agent-session-boundaries.test.ts", "session.prompt", ["keeps a boundary replacement verbatim through threshold compaction","dispatches actionable turn_end for synthetic run failures"]);
cover("agent-session-extension-usage.test.ts", ["session.prompt", "session.appendUsage", "session.getSessionStats"], [
    "counts extension usage of any kind in session stats and the per-model breakdown",
]);
cover("agent-session-retry-events.test.ts", ["extension.setMessageStartHook", "extension.setMessageEndHook", "session.prompt"], [
    "emits extension events before public event subscribers",
]);
cover("1717-2113-agent-session-event-settlement.test.ts", "session.prompt", [
    "runs tool_call handlers after the assistant tool-use message is settled in the session",
]);
cover("9124-runtime-dispose-tool-settlement.test.ts", ["session.prompt", "session.abort"], [
    "persists the aborted tool turn before disconnecting the session",
]);
cover("9340-9777-auto-compaction-cancellation.test.ts", ["session.autoCompact", "session.abort"], [
    "cancels summarization authentication",
]);
cover("9340-9777-auto-compaction-cancellation.test.ts", "session.autoCompact", [
    "reports matching error text as a failure",
    "reports an unrelated AbortError as a failure",
]);
cover("agent-session-codemode.test.ts", ["tools.declaration", "session.setToolLoadout", "session.prompt"], [
    "presents callable tools per codemode.mode",
    "keeps a direct tool activated during a run declared in mode only until the codemode section lists it",
    "lists the namespaces of codemode and deferred tools, and names only the codemode tools",
    "says a tool only scripts reach is callable from a codemode script when the model calls it directly",
    "lists a pending namespace as connecting, and a script's call to its tool waits for the tool",
    "lists hidden direct tools with their guidelines whatever the budget, and shows them through api()",
    "runs nested calls in parallel and returns only the script result",
    "lists models and classifies with catalog auth, ignoring script-supplied fields",
    "generates images with catalog auth and attaches them through image()",
    "notes generated images that the script did not show",
    "reports provider errors as results and invalid arguments as exceptions",
]);
cover("agent-session-codemode.test.ts", ["tools.declaration", "session.setToolLoadout"], [
    "declares models only for the session's own codemode tool",
]);
cover("10285-mcp-tool-renderers.test.ts", "session.exportToHtml", ["renders them in HTML exports too"]);

certify("agent-session-mcp.test.ts", ["session.configureMcpTools", "session.prompt"], [
    "declares directly exposed MCP tools to the model",
    "reaches a direct MCP tool whose parameter names providers reject from codemode, and says so",
    "removes MCP tools with --no-tools",
    "rejects direct model calls to codemode-only MCP tools, saying to call them from a script",
    "keeps codemode-only MCP tools callable across tree navigation",
    "exposes codemode-only MCP tools through codemode and hides them from the model",
    "applies per-tool exposure overrides",
    "lists and reads resources with Codex's resource tools",
    "makes the resource tools callable from codemode for codemode servers",
    "does not activate codemode when autoEnableCodemode is false",
    "reaches deferred MCP tools through codemode when tool_search is not available",
    "warns when deferred MCP tools have neither tool_search nor codemode",
    "lists servers by the first line of their instructions without a configured description",
    "leaves servers with only direct tools out of the servers section",
    "finds tools from scripts with searchTools() and describeTool()",
    "fails a script's call to a server that failed to connect, with why",
    "routes tools whose names differ only in - and _ (reverse: false)",
    "routes tools whose names differ only in - and _ (reverse: true)",
    "lets tool_search declare unnamed MCP tools when --tools names it",
    "finds nothing to load when every matching tool is already declared",
    "treats codemode MCP tools as reachable through an active tool_search",
    "describes the server with its configured description and returns its instructions to scripts",
]);
certify("agent-session-mcp-oauth.test.ts", ["rpc.get_tools", "rpc.close"], [
    "closes the session without refreshing an expiring token",
]);
cover("agent-session-mcp-oauth.test.ts", "rpc.prompt", [
    "signs in through the browser, refreshes expired tokens, and signs out",
    "accepts a pasted redirect URL when the browser cannot reach the callback",
    "uses the configured callback URL and scope",
]);
cover("agent-session-mcp-oauth.test.ts", "rpc.close", ["/.well-known/oauth-authorization-server", "/token"].map((path) =>
    `cancels a sign-in waiting on ${path} when the session shuts down`));

// File-wide entries are restricted to suites whose assertions all exercise
// the same native entry point; mixed suites require individual case titles.
certify("3302-find-path-glob.test.ts", "tool.run");
certify("8964-extension-provider-streaming.test.ts", ["models.registerProvider", "models.streamFixture"]);
certify("6768-copilot-compaction-base-url.test.ts",
    ["credentials.modify", "models.registerProvider", "models.streamFixture", "session.summarize"]);
certify("8537-custom-message-tool-result-ordering.test.ts", ["session.prompt", "session.addCustom"], [
    "appends the message after the turn's tool results instead of between call and result",
    "keeps session entries and message events in the same order as agent state",
]);
certify("2781-skill-collision-precedence.test.ts", "resources.reload");
certify("2753-reload-stale-resource-settings.test.ts", ["resources.reload", "session.reload"]);
certify("8092-extension-realpath-jiti.test.ts", "rpc.get_entries");
certify("11156-pi-ai-models-virtual-module.test.ts", "rpc.get_entries");
certify("9540-extension-loader-lazy.test.ts", "rpc.get_entries");
certify("3592-no-builtin-tools-keeps-extension-tools.test.ts", "rpc.get_tools", [
    "keeps extension tools active when built-in defaults are disabled",
    "still disables all tools when noTools is all",
    "propagates noTools through service-based session creation",
]);
certify("2835-tools-allowlist-filters-extension-tools.test.ts", "rpc.get_tools");
certify("8935-parallel-preflight-abort.test.ts", ["session.prompt", "session.abort"]);
certify("9068-user-bash-fail-closed.test.ts", "rpc.bash", [
    "fails the request without executing bash when a handler throws",
    "fails the request without executing bash when a handler returns an empty result",
    "executes bash normally when a handler returns undefined",
]);
certify("agent-session-runtime.test.ts", ["rpc.fork", "rpc.get_entries"], [
    "reports why an unflushed session cannot be forked",
    "duplicates the current active branch when forking at the current position",
    "duplicates the current active branch in-memory when forking at the current position",
]);
const runtimeFork = new Map([
    ["emits session_before_switch and session_start for new and resume flows", ["rpc.new_session", "rpc.switch_session"]],
    ["honors session_before_switch cancellation for new and resume", ["rpc.new_session", "rpc.switch_session"]],
    ["emits session_before_fork and session_start and honors cancellation", "rpc.fork"],
    ["leaves no copy behind when an import fails on a missing session cwd", ["rpc.import_session", "rpc.get_state"]],
    ["preserves an existing session when importing a file with the same name", ["rpc.import_session", "rpc.get_state"]],
    ["clones a session continued in another cwd into that cwd", ["rpc.switch_session", "rpc.fork", "rpc.bash"]],
    ["keeps a custom session directory across resume, new session and fork", ["rpc.new_session", "rpc.switch_session", "rpc.fork"]],
    ["throws when forking with an invalid entry id", "rpc.fork"],
    ["updates the runtime session cwd on cross-cwd session replacement", ["rpc.switch_session", "rpc.bash", "rpc.fork"]],
    ["restores model and thinking state from the destination session", ["rpc.switch_session", "rpc.get_state"]],
]);
certify("agent-session-codemode.test.ts", "session.prompt", [
    "persists store() writes as custom entries for later calls",
    "appends nothing for failed scripts or scripts without writes",
    "marks where each text item starts and puts console lines last in one text block",
    "resolves bash calls to structured results, also for non-zero exit codes",
    "resolves read calls to text for text files and to image blocks that image() shows",
]);
certify("6324-branch-summary-ambient-auth.test.ts", ["session.summarizeBranch", "session.branch"], [
    "summarizes tree branches when request auth has no API key",
]);
certify("11520-sdk-summary-oauth-auth.test.ts", ["session.summarizeBranch", "session.branch"]);
certify("7187-malformed-package-manifest.test.ts", "resources.resolvePackages");
certify("8328-zero-usage-auto-compaction.test.ts", "session.checkCompaction");
certify("agent-session-compaction-model-overrides.test.ts", "session.prompt", [
    "uses model token settings for pre-prompt compaction and extension preparation",
    "uses model token settings for post-run compaction and extension preparation",
    "uses model token settings for overflow compaction and extension preparation",
    "uses the newly selected model without changing ordinary settings",
]);
certify("agent-session-compaction.test.ts", "session.summarize", [
    "throws when compacting without a model",
    "manually compacts with a custom streamFn when registry auth is absent",
    "persists usage from pi-generated manual compaction",
    "manually compacts with provider-resolved bearer auth",
]);
const compactionStatsTitle = "manually compacts using an extension-provided summary";
certify("5217-compaction-reason.test.ts", "session.autoCompact", [
    "reports threshold reason for auto-compaction",
    "reports overflow reason and willRetry for overflow recovery",
]);
certify("3303-find-nested-gitignore.test.ts", "tool.run");
certify("12066-find-ancestor-glob.test.ts", "tool.run");
certify("6104-find-root-relativization.test.ts", "find.relativize", [
    "preserves the first segment and emits one trailing slash for fd directory output",
    "handles fd output that uses forward slashes under a drive root",
    "keeps deeper search paths unchanged",
    "does not relativize a sibling directory that shares a name prefix",
    "normalizes relative custom-glob results without corrupting them",
    "preserves the first segment for files under /",
    "preserves the first segment and one trailing slash for directories under /",
    "preserves backslashes in POSIX filenames",
    "falls back to path.relative when the absolute paths do not share a prefix",
    "keeps a trailing slash on directories resolved through path.relative",
]);

certify("agent-session-prompt.test.ts", "session.prompt", [
    "prompts while idle and records a single text response",
    "handles a tool call turn and waits for the follow-up LLM response",
    "executes multiple tool calls from one response and continues with a single follow-up response",
    "preserves image attachments in the provider context",
    "throws when prompted during streaming without a streamingBehavior",
    "queues the second prompt into the run the first one started",
    "rejects the second prompt without a streamingBehavior and keeps the first run",
    "throws when prompted during manual compaction",
    "throws when prompting without a model",
    "throws when prompting without configured auth",
]);
certify("agent-session-model-extension.test.ts", "session.setModel", [
    "throws when setModel is called without configured auth",
    "setModel saves the model to the session and emits model_select",
    "only persists model and thinking defaults when requested",
    "applies per-model thinking level override on model switch",
    "falls back to current session thinking level when no per-model or global default is configured",
    "per-model override takes priority over global default during model switch",
]);
certify("agent-session-retry-events.test.ts", "session.prompt", [
    "retries after a transient error and succeeds",
    "retries multiple transient failures and succeeds on the final attempt",
    "finalizes retry state when abort is requested after a retry attempt fails",
    "exhausts max retries and emits a failure event",
    "prompt waits for retry completion even when assistant message_end handling is delayed",
    "does not retry when retry is disabled",
    "does not retry non-retryable errors",
    "waits for the full loop when retry recovery produces tool calls",
    "emits the expected event order for a single prompt",
    "emits the expected event order for a tool call turn",
    "emits streaming deltas for text, thinking, and tool calls in message_update events",
    "emits agent_end for error responses",
    "emits agent_end for aborted runs and persists the aborted assistant message",
]);
certify("agent-session-queue.test.ts", "session.prompt", [
    "delivers extension-origin steering messages before the next LLM call",
    "delivers follow-up messages only after the current run finishes",
    "delivers multiple steering messages in order in one-at-a-time mode",
    "delivers multiple follow-up messages in order in one-at-a-time mode",
    "delivers all steering messages in one batch in all mode",
    "delivers all follow-up messages in one batch in all mode",
    "queues custom messages with deliverAs steer while streaming",
    "queues custom messages with deliverAs followUp while streaming",
    "updates pendingMessageCount and removes queued text before message_start is emitted",
    "removes an image-only steering message after delivery",
]);
certify("12124-websocket-connection-limit-retry.test.ts", "session.prompt");
certify("12164-stored-command-key-auth-status.test.ts", ["credentials.modify", "models.reload", "models.getProviderAuthStatus"]);
certify("10470-rpc-session-replacement-start-once.test.ts", ["rpc.get_state", "rpc.get_entries"]);
certify("5596-missing-theme-export.test.ts", ["rpc.prompt", "rpc.export_html"]);
certify("3317-network-connection-lost-retry.test.ts", "session.prompt");
certify("6019-explicit-provider-retry-message.test.ts", "session.prompt");
certify("6904-dns-transport-retry.test.ts", "session.prompt");
certify("7497-session-discovery-symlink.test.ts", "session.discover");
certify("7269-cli-end-of-options.test.ts", "cli.parse");
certify("7572-provider-retry-settings-merge.test.ts", "settings.providerRetry");
certify("3616-settings-inmemory-reload.test.ts", "settings.memory.reload", [
    "preserves initial settings after direct reload",
    "preserves initial settings after an unrelated setter, flush, and reload",
]);
certify("11613-bash-timeout-after-shell-exit.test.ts", "tool.run");
certify("5303-bash-output-truncation.test.ts", "tool.run");
certify("5208-late-bash-output.test.ts", "bash.custom");
certify("8989-fork-compaction-label-boundary.test.ts", "session.fork");
certify("agent-session-bash-persistence.test.ts", "session.executeBash", [
    "executes bash commands and records the result",
]);
certify("6260-inline-extension-naming.test.ts", "extensions.loadInline");
certify("3686-session-name-event.test.ts", "session.setSessionName");
certify("11451-thinking-level-after-tree-navigation.test.ts", ["session.setThinkingLevel", "session.branch", "session.prompt"], [
    "records the live thinking level on the new branch before the next prompt",
]);
certify("5996-session-name-newlines.test.ts", "session.setSessionName");
certify("9789-context-handler-system-messages.test.ts", "session.prompt");
certify("5998-blocked-tool-terminate.test.ts", "session.prompt");
certify("6647-compaction-retries-transient-stream-drop.test.ts", "session.summarize");
certify("7048-compaction-truncated-summary.test.ts", "session.summarize");
certify("3982-message-end-cost-override.test.ts", "session.prompt");
certify("tree-during-streaming.test.ts", ["session.prompt", "session.prepareTreeNavigation"]);
certify("11227-recovery-omits-tool-results.test.ts", ["session.appendMessage", "session.prompt"]);
certify("pre-prompt-compaction-no-continue.test.ts", ["session.appendMessage", "session.prompt"]);
certify("6363-agent-settled-event.test.ts", "session.prompt", [
    "emits one agent_settled event after automatic retry finishes",
    "settles only after follow-ups queued by agent_end handlers run",
]);
certify("1717-2113-agent-session-event-settlement.test.ts", "session.prompt", [
    "keeps persisted assistant/toolResult message order when extension message_end handlers yield",
]);
certify("lax-message-content.test.ts", "session.prompt", [
    "normalizes tool results from untyped tools that omit content",
    "normalizes null content in message_end extension replacements",
]);
for (const [title, mode] of [
    ["stdin read EIO records a lost terminal, runs session cleanup, then exits with 129", "lost"],
    ["stdin setRawMode EIO records a lost terminal, runs session cleanup, then exits with 129", "tty-eio"],
    ["stdin setRawMode ENOTTY records a lost terminal, runs session cleanup, then exits with 129", "tty-enotty"],
    ["stdout write EIO records a lost terminal, runs session cleanup, then exits with 129", "lost-output"],
    ["stdout write EPIPE records a lost terminal, runs session cleanup, then exits with 129", "write-epipe"],
    ["re-entrant shutdown is a no-op", "twice"],
    ["repeated errors run session cleanup once", "lost"],
    ["hung session cleanup is cut off by the exit timeout", "hung"],
    ["a running shutdown (SIGHUP) is not cut short, only bounded", "signal-lost"],
    ["other stdin errors still crash", "read-other"],
])
    cover("5080-signal-shutdown-extension-cleanup.test.ts", `interactive.shutdown.${mode}`, [title]);
cover("5724-sigterm-signal-exit.test.ts", "interactive.shutdown.twice", [
    "keeps signal handlers registered while signal-triggered cleanup is pending",
]);

export function nativeEvidence(file, title) {
    if (file === "5080-signal-shutdown-extension-cleanup.test.ts") {
        if (title === "signal-triggered shutdown emits session_shutdown before terminal writes" ||
            title === "signal-triggered shutdown does not print a resume hint") return "interactive.shutdown.signal";
        if (title === "interactive quit stops the TUI before emitting session_shutdown" ||
            title === "interactive quit prints a resume hint for persisted sessions") return "interactive.shutdown.quit";
    }
    if (file === "agent-session-compaction.test.ts" && title === compactionStatsTitle) {
        return ["session.summarize", "session.getSessionStats"];
    }
    if (file === "5109-exclude-tools.test.ts") return "rpc.get_tools";
    if (file === "5868-rpc-unknown-command-id.test.ts" &&
        title === "preserves the request id on unknown command errors") return "rpc.foobar";
    if (file === "12119-copy-after-abort-or-error.test.ts") {
        if (title === "returns the previous answer after Esc during a tool call") return ["session.prompt", "session.abort"];
        if (title === "returns the previous answer after a provider error" ||
            title === "keeps a reply that ended normally without text as the last reply") return "session.prompt";
    }
    if (file === "agent-session-retry-events.test.ts" &&
        title === "cancels retry sleep when abortRetry is called") return ["session.prompt", "session.abortRetry"];
    if (file === "7150-rpc-prompt-during-compaction.test.ts" &&
        title === "rejects an RPC prompt while manual compaction is in progress") return ["session.summarize", "session.beginPromptPreflight"];
    if (file === "7253-manual-compact-during-response.test.ts" &&
        title === "persists the aborted response before running the requested manual compaction") return ["session.prompt", "session.abort", "session.summarize"];
    if (file === "9178-tree-during-compaction.test.ts") {
        if (title === "rejects navigation before the active leaf can change") return ["session.summarize", "session.prepareTreeNavigation"];
        if (title === "rejects a second navigation while the first is waiting") return ["session.prepareTreeNavigation", "session.branch", "session.endTreeNavigation"];
    }
    if (file === "9154-prompt-during-tree-navigation.test.ts") {
        const navigation = ["session.prepareTreeNavigation", "session.endTreeNavigation"];
        return [...navigation, title === "allows navigation from an extension command"
            ? "session.resolveCommand" : "session.beginPromptPreflight"];
    }
    if (file === "9221-reload-during-tool.test.ts") {
        if (title.startsWith("rejects command reload")) return ["session.prompt", "session.resolveCommand", "session.checkReload"];
        if (title.startsWith("rejects direct reload")) return ["session.prompt", "session.checkReload"];
        if (title === "rejects reload during compaction") return ["session.summarize", "session.checkReload"];
        if (title === "rejects reload during tree navigation") return ["session.prepareTreeNavigation", "session.checkReload"];
    }
    if (file === "virtual-models.test.ts" && title !== "projects the session once per request under a virtual selection") {
        const route = ["models.registerVirtual", "session.setModel", "session.prompt"];
        if (title === "checks compaction against the physical model that produced the response") return route;
        if (title === "ends the run with an error response when routing fails and keeps the last physical limits") return [...route, "session.getContextUsage"];
        if (["stores router state on the branch and passes it to later requests", "does not route compactions that an extension supplies",
            "routes compaction summaries to the resolved model"].includes(title)) return [...route, "session.summarize"];
        return route;
    }
    if (file === "12576-tree-summary-selected-user-message.test.ts") {
        if (title === "keeps selecting an assistant message at the leaf a no-op") return "session.prepareTreeNavigation";
        return ["session.prepareTreeNavigation", "session.summarizeBranch", "session.branch"];
    }
    if (file === "8611-thinking-toggle-pending-bash-output.test.ts" && title === "preserves partial bash output") {
        return ["transcript.event", "transcript.toggleThinking", "transcript.snapshot"];
    }
    if (file === "4167-thinking-toggle-pending-tool-render.test.ts") {
        if (title === "keeps unresolved rendered tool calls registered for live completion events") return ["transcript.load", "transcript.event"];
        if (title === "does not keep completed historical tool calls registered as pending") return "transcript.load";
    }
    if (file === "5433-extension-oauth-prompt-input.test.ts") {
        if (title === "keeps previous prompt input stable when a later prompt is active") {
            return ["login.showPrompt", "login.handleInput", "login.render"];
        }
        if (title === "keeps previous manual input stable when a later prompt is active") {
            return ["login.showManualInput", "login.showPrompt", "login.handleInput", "login.render"];
        }
        if (title === "preserves auth instructions when showing a prompt") return ["login.showAuth", "login.showPrompt", "login.render"];
        if (title === "preserves neutral information and links when showing a prompt") return ["login.showInfo", "login.showPrompt", "login.render"];
        if (title === "preserves setup details when showing a prompt") return ["login.showDetails", "login.showPrompt", "login.render"];
    }
    if (file === "6999-models-json-hot-reload.test.ts" &&
        title === "reloads models.json when opening /model") return ["models.get", "models.openSelector", "models.renderSelector"];
    if (file === "3217-scoped-model-order.test.ts" &&
        title === "preserves scoped model order in the /model scoped tab") return ["models.openSelector", "models.renderSelector"];
    if (file === "3217-scoped-model-order.test.ts" &&
        title === "propagates reordered scoped models back to the session state") return ["models.openScopedOrder", "models.scopedOrderInput"];
    if (file === "7209-model-selector-filter-resets-selection.test.ts" &&
        /^moves selection to the first row in the (All|Scoped) tab when typing a query$/.test(title)) {
        return ["models.openSelector", "models.selectorInput", "models.renderSelector"];
    }
    if (file === "print-mode-session-start-events.test.ts" &&
        title === "streams entries appended by session_start at startup and after ctx.newSession()") return "print.session";
    if (file === "6363-agent-settled-event.test.ts" &&
        title === "extension command waitForIdle waits for session-level settlement") {
        return ["session.prompt", "session.resolveCommand", "session.waitForIdle"];
    }
    if (file === "11451-thinking-level-after-tree-navigation.test.ts" &&
        title === "does not record a level that only differs from the branch by clamping") {
        return ["session.setThinkingLevel", "session.appendThinkingLevelChange", "session.prompt"];
    }
    if (file === "agent-session-codemode.test.ts") {
        if (title === "summarizes union and multi-line output types instead of inlining them" ||
            title === "summarizes output fields behind local schema references") return "session.setToolLoadout";
        if (title === "adds the usage of nested results to the codemode result") {
            return ["session.setToolLoadout", "session.prompt", "session.getSessionStats"];
        }
        if (title === "reports script failures as results that keep partial output and the calls that ran" ||
            title === "attaches only the images the script passes to image(), in output order, each after its saved path" ||
            title === "routes nested calls through extension hooks" ||
            title === "keeps structured content that tool_result handlers replace along with the content") {
            return ["session.setToolLoadout", "session.prompt"];
        }
        if (title === "runs without a session, starting from an empty store") return ["rpc.codemode", "rpc.get_entries"];
        if (title === "folds store entries from the root, ignoring malformed data") return "rpc.codemode_read_store";
        if (title === "loads the values written on the current branch") return ["session.prompt", "session.moveLeaf"];
        if (title === "truncates output to the token budget and spills the full text" ||
            title === "formats output at the item limit in linear time" ||
            title === "applies the timeout_ms option and rejects invalid options" ||
            title === "limits script memory so runaway allocations fail inside the script") return "rpc.codemode";
    }
    if (file === "agent-session-runtime.test.ts" && runtimeFork.has(title)) return runtimeFork.get(title);
    if (file === "agent-session-prompt.test.ts" && title === "sendUserMessage while idle triggers a turn") {
        return ["session.prepareUserMessage", "session.prompt"];
    }
    if (file === "8537-custom-message-tool-result-ordering.test.ts" &&
        title === "produces an llm history where every tool result follows its tool call") {
        return ["session.prompt", "session.addCustom", "messages.toLlm"];
    }
    if (file === "agent-session-compaction-model-overrides.test.ts" &&
        title === "uses model token settings for manual compaction and extension preparation") return "session.summarize";
    if (file === "lax-message-content.test.ts" && [
        "normalizes null or missing content when loading session message entries",
        "normalizes null content when loading custom message entries",
        "keeps valid message content untouched when loading session entries",
    ].includes(title)) return "session.entryMessages";
    if (file === "lax-message-content.test.ts" &&
        title === "normalizes null content in custom messages from extensions") return "session.addCustom";
    if (file === "3616-settings-inmemory-reload.test.ts" &&
        title === "preserves initial settings when DefaultResourceLoader reloads") return "resources.reload";
    if (["7290-json-stream-linear.test.ts", "7911-json-stream-usage.test.ts",
        "7925-toolcall-start-metadata.test.ts"].includes(file)) return ["session.prompt", "events.toJson"];
    if (file === "agent-session-boundaries.test.ts" && [
        "finishes retry bookkeeping when a retry receives a nonretryable error",
        "marks the exhausted retry run as final",
        "keeps truncated tool attempts in context for the natural next turn",
        "resets length recovery after a successful intermediate assistant turn",
        "gives a distinct queued follow-up its own length-recovery budget",
    ].includes(title)) return "session.prompt";
    if (file === "agent-session-boundaries.test.ts") {
        if ([
            "preserves steering queue scheduling around a turn_end handoff",
            "preserves follow-up queue scheduling around a turn_end handoff",
            "preserves both queue scheduling around a turn_end handoff",
            "keeps boundary input verbatim through threshold compaction when metadata follows it",
            "keeps a pre-settlement follow-up deferred until the explicit continuation would stop",
            "does not consume queued input when pre-settlement drafts leave system-only context",
            "recovers an explicit overflow error after a retained boundary replacement",
            "keeps follow-up work behind an automatic error retry",
            "commits a retain-none turn_end compaction and explicitly continues once",
            "refreshes canonical context before publishing boundary entry notifications",
            "continues from an agent_before_settle custom message before final settlement",
            "persists custom context queued by agent_end before pre-settlement continuation",
            "does not let an invalid explicit continuation suppress natural tool continuation",
            "persists custom context sent during pre-settlement before continuing",
        ].includes(title)) return ["session.prompt", "session.previewBoundary"];
        if (title === "does not trigger threshold compaction from post-edit usage captured before a later compaction") {
            return ["session.refreshContext", "session.checkCompaction"];
        }
        if ([
            "omits a recoverable projected replacement by its source entry ID",
            "keeps omissions and does not retry when recovery compaction fails",
        ].includes(title)) return ["session.prompt", "session.buildSessionProjection"];
        if (title === "does not treat retained pre-compaction assistant usage as post-compaction usage") {
            return ["session.refreshContext", "session.getContextUsage"];
        }
        if ([
            "does not compact from usage belonging to a boundary-omitted assistant",
            "does not trigger successful-response overflow from usage captured before a boundary edit",
        ].includes(title)) return ["session.prompt", "session.getContextUsage"];
    }
    if (file === "agent-session-boundaries.test.ts" &&
        title === "commits pre-settlement drafts but suppresses continuation when aborted during the hook") return ["session.abort", "session.prompt"];
    if (file === "9340-9777-auto-compaction-cancellation.test.ts") {
        if (title === "does not start post-run auto-compaction after abort") return ["session.abort", "session.prompt"];
        if (title === "cancels synchronously from compaction_start") return ["session.abortCompaction", "session.autoCompact"];
        if (title === "reports extension cancellation as aborted") return "session.autoCompact";
    }
    if (file === "agent-session-bash-persistence.test.ts" && [
        "records bash results immediately while idle",
        "does not emit message_end for bash execution messages",
    ].includes(title)) return "session.recordBashResult";
    if (file === "agent-session-bash-persistence.test.ts" &&
        title === "defers bash results while streaming and flushes them before the next prompt") return ["session.recordBashResult", "session.prompt"];
    if (file === "agent-session-bash-persistence.test.ts" &&
        title === "persists user, assistant, toolResult, and custom messages in order") return ["session.addCustom", "session.prompt"];
    if (file === "agent-session-bash-persistence.test.ts" &&
        title === "persists aborted assistant messages") return ["session.abort", "session.prompt"];
    if (file === "agent-session-bash-persistence.test.ts" && [
        "cancels running bash commands with abortBash",
        "keeps newer bash execution tracked when an older execution finishes",
        "aborts all active bash executions",
    ].includes(title)) return ["session.abortCustomBash", "session.finishCustomBash", "session.isCustomBashRunning"];
    if (file === "agent-session-bash-persistence.test.ts" && [
        "records bash output through custom operations",
        "streams bash output to the callback and session events",
        "strips a color reset split inside its parameters",
        "strips a color code split right after ESC",
        "strips an OSC sequence split before its terminator",
        "flushes an incomplete multi-byte character at the end of output",
        "does not hold back output behind a long unterminated sequence",
    ].includes(title)) return ["session.customBashChunk", "session.finishCustomBash"];
    if (file === "agent-session-prompt.test.ts" && [
        "queues a custom message sent while before_agent_start runs into the starting run",
        "includes a custom message sent without triggerTurn while the run starts in its first request",
    ].includes(title)) return ["session.addCustom", "session.prompt"];
    if (file === "agent-session-prompt.test.ts" &&
        title === "aborts a run when abort is requested while before_agent_start runs") return ["session.abort", "session.prompt"];
    if (file === "agent-session-prompt.test.ts" &&
        title === "dispatches extension commands without consuming a provider response") return ["session.resolveCommand", "faux.pending"];
    if (file === "agent-session-prompt.test.ts" &&
        title === "extension sendUserMessage can opt into extension command dispatch") return "session.resolveCommand";
    if (file === "2023-queued-slash-command-followup.test.ts") return ["session.resolveCommand", "session.prompt"];
    if (file === "agent-session-prompt.test.ts" && [
        "does not report streamingBehavior to input handlers while idle",
        "reports streamingBehavior to input handlers while streaming",
    ].includes(title)) return ["session.inputStep", "session.prompt"];
    if ((file === "agent-session-queue.test.ts" && title === "runs direct steering and follow-up messages through input handlers") ||
        (file === "agent-session-model-extension.test.ts" && title === "allows extension input handlers to transform or handle input")) {
        return ["session.inputStep", "session.prompt"];
    }
    if (file === "agent-session-queue.test.ts" && [
        "dispatches extension commands immediately when prompted while idle",
        "throws when queueing an extension command with steer",
        "throws when queueing an extension command with followUp",
    ].includes(title)) return "session.resolveCommand";
    if (file === "agent-session-queue.test.ts" && title === "injects nextTurn custom messages into the next prompt") {
        return ["session.addCustom", "session.prompt"];
    }
    if (file === "agent-session-queue.test.ts" && title === "delivers follow-ups queued during agent_end") {
        return ["session.setToolLoadout", "session.prompt"];
    }
    if (file === "8337-utf8-bom-parsing.test.ts") {
        return ["text.splitBom", "resources.parseFrontmatter", "settings.disk.load", "settings.disk.update"];
    }
    if (file === "agent-session-compaction.test.ts" && [
        "keeps overflow wording when a repeated length stop fills the context window",
        "does not retry overflow recovery more than once",
        "ignores stale pre-compaction assistant usage on pre-prompt checks",
        "triggers threshold compaction for error messages using the last successful usage",
        "does not trigger threshold compaction for error messages when no prior usage exists",
        "does not trigger threshold compaction when only kept pre-compaction usage exists",
        "does not trigger threshold compaction below the threshold or when disabled",
    ].includes(title)) return "session.checkCompaction";
    if (file === "agent-session-compaction.test.ts" && [
        "notifies extensions when auto-compaction fails",
        "auto-compacts with a custom streamFn when registry auth is absent",
    ].includes(title)) return "session.autoCompact";
    if (file === "agent-session-compaction.test.ts" && [
        "compacts and resumes after a length stop below the desired output limit",
        "does not compact after a terminating tool result",
        "does not compact when a length stop reaches the desired output limit",
        "compacts after an oversized tool result in the same run (model override: false)",
        "compacts after an oversized tool result in the same run (model override: true)",
        "includes steering queued during compaction in the resumed assistant request",
    ].includes(title)) return "session.prompt";
    if (file === "agent-session-compaction.test.ts" && [
        "throws when compacting without configured auth",
        "uses the standalone compaction request context",
    ].includes(title)) return "session.summarize";
    if (file === "agent-session-compaction.test.ts" && title === "cancels in-progress manual compaction when abortCompaction is called") {
        return ["session.summarize", "session.abortCompaction"];
    }
    if (file === "agent-session-compaction.test.ts" && title === "aborts an in-progress manual compaction and waits until the session is idle") {
        return ["session.summarize", "session.abort", "session.prompt"];
    }
    if (file === "agent-session-compaction.test.ts" && title === "allows a queued prompt to start when manual compaction ends") {
        return ["session.summarize", "session.prompt"];
    }
    if (file === "agent-session-tool-orchestration.test.ts" &&
        title === "leaves results without nested calls unchanged") return "session.prompt";
    if (file === "agent-session-prompt.test.ts" &&
        title === "queues prompts released together from async input handlers") return ["session.beginPromptPreflight", "session.prompt"];
    if (file === "agent-session-prompt.test.ts" &&
        title === "keeps the same system prompt for every request of the run") return "session.prompt";
    if (file === "5217-compaction-reason.test.ts" && title === "reports manual reason for compact()") {
        return "session.summarize";
    }
    if (file === "agent-session-model-extension.test.ts") {
        if (title === "allows extension context handlers to modify messages before the LLM call") return "session.prompt";
        if (title === "allows extension tool_call handlers to block tool execution" ||
            title === "allows extension tool_result handlers to modify tool results") return "session.prompt";
        if (title === "persists the requested default thinking level even when the current model clamps it") {
            return "session.setThinkingLevel";
        }
        if ([
            "cycleModel and cycleThinkingLevel are session-only by default",
            "clamps thinking levels to model capabilities and cycles available levels",
            "cycles xhigh before max when both are supported",
        ].includes(title)) return "session.cycleThinkingLevel";
    }
    if (file === "agent-session-model-extension.test.ts" && [
        "cycles through scoped models and preserves the scoped thinking preference",
        "cycles to the only scoped model and to the first scoped model from outside the scope",
    ].includes(title)) {
        return "session.cycleModel";
    }
    if (file === "agent-session-prompt.test.ts" && [
        "expands skill commands before sending the prompt",
        "expands prompt templates before sending the prompt",
        "sendUserMessage can opt into prompt template expansion",
    ].includes(title)) {
        return "prompt.expand";
    }
    if (file === "6104-find-root-relativization.test.ts" && title === "relativizes custom glob results against a root search path") {
        return "find.customResult";
    }
    if (file === "agent-session-mcp.test.ts" &&
        (title === "filters MCP tools by the mcp__ entries of --tools" || title === "removes MCP tools matching --exclude-tools patterns" ||
            title === "keeps MCP tools when --tools names no MCP tool")) {
        return "session.configureMcpTools";
    }
    if (file === "agent-session-mcp.test.ts") {
        if (title === "does not hold the first prompt for codemode servers that are still connecting" ||
            title === "answers a search across namespaces without waiting for a connecting server, and says so" ||
            title === "does not wait for servers a codemode script does not name" ||
            title === "waits for servers before tool_search searches" ||
            title === "waits for a connecting server before a script looks up tools" ||
            title === "waits for servers whose script identifiers differ from their names" ||
            title === "lists a server with direct tools as connecting while the first prompt waits for it" ||
            title === "leaves servers with only direct tools out of the servers section" ||
            title === "fails a script's call to a tool the connecting server does not bring" ||
            title.startsWith("calls a connecting server's tool from a codemode script once it is there (") ||
            /^holds the first prompt for servers with direct tools(?: only up to startupWaitMs)?$/.test(title)) {
            return ["session.configureMcpTools", "session.prompt"];
        }
        if (title === "keeps the codemode description unchanged when the server connects") {
            return ["session.configureMcpTools", "session.refreshMcpTools"];
        }
        if (title === "keeps direct tools declared in mode only until a codemode section lists them") {
            return ["session.configureMcpTools", "session.applySettings", "session.prompt"];
        }
        if (title === "lists a server as connecting before it connects and appends its summary with the next prompt") {
            return ["session.configureMcpTools", "session.refreshMcpTools", "session.prompt"];
        }
        if (/^withdraws and restores (direct|codemode) MCP tools the server changes$/.test(title)) {
            return ["session.configureMcpTools", "session.prompt", "session.refreshMcpTools"];
        }
        if (title === "activates tool_search for deferred MCP tools and keeps loaded tools declared on the branch" ||
            title === "does not declare unnamed MCP tools restored from the transcript") {
            return ["session.configureMcpTools", "session.prompt", "session.branch", "session.restoreMcpToolLoads"];
        }
        if (title === "tells scripts what directly exposed MCP tools resolve to") {
            return ["session.configureMcpTools", "session.setActiveMcpTools"];
        }
        if (title === "does not let codemode call itself or inactive direct tools") {
            return ["session.configureMcpTools", "session.prompt", "session.setActiveMcpTools"];
        }
    }
    if (file === "agent-session-mcp-oauth.test.ts" && (title === "registers with the configured client name" ||
        title === "adds the listening port to a callback URL without one" ||
        title === "gives up on pi mcp login after --timeout, also while the authorization server hangs")) {
        return "cli.mcpLogin";
    }
    if (file === "agent-session-mcp-oauth.test.ts" && title === "uses credentials from pi mcp login on the next turn") {
        return ["cli.mcpLogin", "rpc.prompt", "rpc.get_messages"];
    }
    const single = covered.find((entry) => entry.file === file && entry.titles.has(title));
    if (single) return single.method;
    const rule = cases.get(file);
    return rule && (!rule.titles || rule.titles.has(title)) ? rule.method : undefined;
}
