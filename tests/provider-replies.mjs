// Replies of the four model APIs, as a server streams them.
const chunk = (delta, finish_reason = null, rest = {}) => ({ id: "chat-1", model: "answering", choices: [{ index: 0, delta, finish_reason }], ...rest });
const done = "data: [DONE]\n\n";
const chatUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 5 },
    completion_tokens_details: { reasoning_tokens: 7 }, cost: 0.25, is_byok: false };
const call = (index, fields) => ({ tool_calls: [{ index, ...fields }] });
const item = (type, output_index, item) => ({ type: `response.output_item.${type}`, output_index, item });
const completed = (response = {}) => ({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
        output_tokens_details: { reasoning_tokens: 6 } }, ...response } });
const start = { type: "message_start", message: { id: "msg_1", model: "claude-answering", usage: { input_tokens: 50, output_tokens: 1,
    cache_read_input_tokens: 10, cache_creation_input_tokens: 8, cache_creation: { ephemeral_1h_input_tokens: 3 } } } };
const block = (index, content_block, ...deltas) => [{ type: "content_block_start", index, content_block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }];
const stop = (stop_reason, rest = {}) => [{ type: "message_delta", delta: { stop_reason, ...rest }, usage: { output_tokens: 20 } }, { type: "message_stop" }];
const candidate = (parts, rest = {}) => ({ responseId: "g-1", candidates: [{ content: { parts }, ...rest }] });
const tokens = { usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 10, thoughtsTokenCount: 5, cachedContentTokenCount: 20, totalTokenCount: 95 } };

const piUsage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 0, reasoning: 2, totalTokens: 18, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5 } };
const finish = (rest = {}) => ({ type: "done", reason: "stop", usage: piUsage, responseId: "r-1", responseModel: "answering", ...rest });

export const replies = {
    "pi-messages": {
        text: [{ type: "start" }, { type: "text_start", contentIndex: 0 }, { type: "text_delta", contentIndex: 0, delta: "hé" }, { type: "text_delta", contentIndex: 0, delta: "llo" },
            { type: "text_end", contentIndex: 0, content: "héllo", contentSignature: "s" }, finish(), done],
        thinking: [{ type: "start" }, { type: "thinking_start", contentIndex: 0 }, { type: "thinking_delta", contentIndex: 0, delta: "hm" },
            { type: "thinking_end", contentIndex: 0, content: "hm!", contentSignature: "c2ln", redacted: true }, { type: "text_start", contentIndex: 1 },
            { type: "text_delta", contentIndex: 1, delta: "x" }, { type: "text_end", contentIndex: 1, content: "x" }, finish({ providerThinkingLevel: "max" })],
        calls: [{ type: "start" }, { type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "read" }, { type: "toolcall_delta", contentIndex: 0, delta: '{"path":' },
            { type: "toolcall_delta", contentIndex: 0, delta: '"a"}' }, { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" }, thoughtSignature: "t" } },
            { type: "toolcall_start", contentIndex: 1, id: "c2", toolName: "bash" }, { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "c2", name: "bash", arguments: {} } }, finish({ reason: "toolUse" })],
        callWithoutEnd: [{ type: "start" }, { type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "read" }, { type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a' }, finish({ reason: "length" })],
        rewrite: [{ type: "start" }, finish({ rewrite: { from: "a", to: "b" } })],
        error: [{ type: "start" }, { type: "text_start", contentIndex: 0 }, { type: "text_delta", contentIndex: 0, delta: "a" }, { type: "error", reason: "error", errorMessage: "Overloaded", usage: piUsage }],
        errorWithoutWords: [{ type: "start" }, { type: "error", reason: "error", usage: piUsage }],
        aborted: [{ type: "start" }, { type: "error", reason: "aborted", errorMessage: "gone", usage: piUsage }],
        wrongIndex: [{ type: "start" }, { type: "text_start", contentIndex: 0 }, { type: "text_delta", contentIndex: 1, delta: "a" }],
        negativeIndex: [{ type: "start" }, { type: "text_start", contentIndex: -1 }],
        otherKind: [{ type: "start" }, { type: "novel" }, finish()],
        truncated: [{ type: "start" }, { type: "text_start", contentIndex: 0 }, { type: "text_delta", contentIndex: 0, delta: "ha" }],
        malformed: [{ type: "start" }, "data: {oops\n\n"],
        empty: [],
        longBody: { status: 500, body: "é".repeat(9000) },
        coded: { status: 402, body: JSON.stringify({ error: { message: "Out of credit", code: "no_credit", extra: [1] } }) },
    },
    "openai-completions": {
        text: [chunk({ role: "assistant" }), chunk({ content: "hé" }), chunk({ content: "llo" }), chunk({}, "stop"), { id: "chat-1", choices: [], usage: chatUsage }, done],
        reasoning: [chunk({ reasoning_content: "hmm " }), chunk({ reasoning_content: "yes" }), chunk({ content: "ok" }), chunk({}, "stop"), done],
        reasoningField: [chunk({ reasoning: "a", content: "b" }), chunk({ reasoning: "c", content: "d" }, "end"), done],
        details: [chunk({ reasoning: "th", reasoning_details: [{ type: "reasoning.text", text: "th", index: 0, format: "x" }] }),
            chunk({ reasoning: "ink", reasoning_details: [{ type: "reasoning.text", text: "ink", index: 0 }] }),
            chunk({ reasoning_details: [{ type: "reasoning.text", signature: "sig", index: 0 }, { type: "reasoning.encrypted", data: "zz", id: "e1" }] }),
            chunk({ content: "x" }, "stop"), done],
        opaque: [chunk({ reasoning_text: "deep" }), chunk({ reasoning_opaque: "blob" }), chunk({ content: "x" }, "stop"), done],
        calls: [chunk(call(0, { id: "c1", function: { name: "read", arguments: "" } })), chunk(call(0, { function: { arguments: '{"path":' } })),
            chunk(call(0, { function: { arguments: '"a"}' } })), chunk(call(1, { id: "c2", function: { name: "bash", arguments: '{"command":"ls"}' } })), chunk({}, "tool_calls"), done],
        brokenCall: [chunk(call(0, { id: "c1", function: { name: "read", arguments: '{"path": "a' } })), chunk({}, "tool_calls"), done],
        customCall: [chunk(call(0, { id: "c1", type: "custom", custom: { name: "script", input: 'say "' } })), chunk(call(0, { custom: { input: 'hi"\n' } })), chunk({}, "tool_calls"), done],
        length: [chunk({ content: "cut" }, "length", { usage: chatUsage }), done],
        filtered: [chunk({ content: "no" }, "content_filter"), done],
        noReason: [chunk({ content: "half" }), done],
        native: [{ ...chunk({ content: "" }, "stop"), choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }] }, done],
        nativeError: [{ id: "x", choices: [{ index: 0, delta: { content: "x" }, finish_reason: "error", native_finish_reason: "OTHER" }] }, done],
        streamError: [chunk({ content: "a" }), { error: { message: "Overloaded", code: 502, metadata: { raw: "upstream said no" } } }],
        malformed: [chunk({ content: "a" }), "data: {oops\n\n"],
        choiceUsage: [{ id: "x", choices: [{ index: 0, delta: { content: "a" }, finish_reason: "stop", usage: { prompt_tokens: 5, completion_tokens: 2, cached_tokens: 1 } }] }, done],
    },
    "openai-responses": {
        text: [{ type: "response.created", response: { id: "resp_0" } }, item("added", 0, { type: "message", id: "msg_1", content: [] }),
            { type: "response.output_text.delta", output_index: 0, delta: "hé" }, { type: "response.output_text.delta", output_index: 0, delta: "llo" },
            item("done", 0, { type: "message", id: "msg_1", phase: "final_answer", content: [{ type: "output_text", text: "héllo" }] }), completed()],
        reasoning: [item("added", 0, { type: "reasoning", id: "rs_1", summary: [] }), { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "think" },
            { type: "response.reasoning_summary_part.done", output_index: 0 },
            item("done", 0, { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "think" }, { type: "summary_text", text: "more" }] }),
            item("added", 1, { type: "message", id: "msg_2", content: [] }), item("done", 1, { type: "message", id: "msg_2", content: [{ type: "refusal", refusal: "no" }] }),
            completed({ output: [{ type: "reasoning", id: "rs_1", encrypted_content: "late" }], service_tier: "priority",
                input_transformations: [{ type: "reasoning", id: "rs_0", action: "removed", reason: "expired" }, { type: "reasoning", id: "rs_x", action: "removed", reason: "turn_boundary" }] })],
        calls: [item("added", 0, { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" }),
            { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":"' }, { type: "response.function_call_arguments.delta", output_index: 0, delta: 'a"}' },
            { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"path":"a"}' },
            item("done", 0, { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"a"}', namespace: "ns" }), completed({ service_tier: "flex" })],
        customCall: [item("added", 0, { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "script", input: "" }),
            { type: "response.custom_tool_call_input.delta", output_index: 0, delta: 'say "' }, { type: "response.custom_tool_call_input.delta", output_index: 0, delta: 'x"\n' },
            { type: "response.custom_tool_call_input.done", output_index: 0, input: 'say "x"\n' },
            item("done", 0, { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "script", input: 'say "x"\n' }), completed()],
        customChanged: [item("added", 0, { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "script", input: "abc" }),
            item("done", 0, { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "script", input: "xyz" }), completed()],
        lateItem: [item("done", 0, { type: "message", id: "msg_1", content: [{ type: "output_text", text: "all at once" }] }), completed()],
        unfinishedCall: [item("added", 0, { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{" }), completed()],
        incomplete: [item("done", 0, { type: "message", id: "m", content: [{ type: "output_text", text: "cut" }] }),
            { ...completed({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), type: "response.incomplete" }],
        filtered: [{ ...completed({ status: "incomplete", incomplete_details: { reason: "content_filter" } }), type: "response.incomplete" }],
        failed: [{ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "sorry" } } }],
        limit: [{ type: "response.failed", response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }],
        errorEvent: [{ type: "error", code: "rate_limit", message: "slow down" }],
        truncated: [item("added", 0, { type: "message", id: "msg_1", content: [] }), { type: "response.output_text.delta", output_index: 0, delta: "ha" }],
    },
    "anthropic-messages": {
        text: [start, ...block(0, { type: "text", text: "" }, { type: "text_delta", text: "hé" }, { type: "text_delta", text: "llo" }), ...stop("end_turn")],
        thinking: [start, ...block(0, { type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "hm" }, { type: "signature_delta", signature: "c2" }, { type: "signature_delta", signature: "ln" }),
            ...block(1, { type: "redacted_thinking", data: "blob" }), ...block(2, { type: "text", text: "" }, { type: "text_delta", text: "ok" }), ...stop("stop_sequence")],
        calls: [start, ...block(0, { type: "tool_use", id: "toolu_1", name: "read", input: {} }, { type: "input_json_delta", partial_json: '{"path":' }, { type: "input_json_delta", partial_json: '"a"}' }),
            ...block(1, { type: "tool_use", id: "toolu_2", name: "bash", input: {} }), ...stop("tool_use")],
        brokenCall: [start, ...block(0, { type: "tool_use", id: "toolu_1", name: "read", input: {} }, { type: "input_json_delta", partial_json: '{"path": tru' }), ...stop("tool_use")],
        length: [start, ...block(0, { type: "text", text: "" }, { type: "text_delta", text: "cut" }), ...stop("max_tokens")],
        refusal: [start, ...stop("refusal", { stop_details: { explanation: "Not this" } })],
        sensitive: [start, ...stop("sensitive")],
        unknownStop: [start, ...stop("whatever")],
        changed: [start, ...block(0, { type: "text", text: "a" }),
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 }, input_transformations: [{ type: "thinking_dropped", path: "messages.1", reason: null }] }, { type: "message_stop" }],
        truncated: [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ha" } }],
        errorEvent: [start, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }],
        controlCharacters: [start, 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"a\tb"}}\n\n',
            { type: "content_block_stop", index: 0 }, ...stop("end_turn")],
        malformed: [start, "event: content_block_start\ndata: {nope\n\n"],
        empty: [],
        strictTools: (count) => count > 1 ? [start, ...block(0, { type: "text", text: "ok" }), ...stop("end_turn")]
            : { status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Too many strict tools (30). Maximum is 20." } }) },
    },
    "google-generative-ai": {
        text: [candidate([{ text: "hé" }]), candidate([{ text: "llo" }], { finishReason: "STOP" }), tokens],
        thinking: [candidate([{ text: "hm", thought: true }]), candidate([{ text: "", thought: true, thoughtSignature: "c2ln" }]), candidate([{ text: "ok", thoughtSignature: "dHh0" }], { finishReason: "STOP" })],
        calls: [candidate([{ text: "x" }, { functionCall: { id: "g1", name: "read", args: { path: "a" } }, thoughtSignature: "c2ln" }]), candidate([{ functionCall: { id: "g2", name: "bash" } }], { finishReason: "STOP" }), tokens],
        length: [candidate([{ text: "cut" }], { finishReason: "MAX_TOKENS" })],
        safety: [candidate([], { finishReason: "SAFETY" })],
        blocked: [{ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "bad", safetyRatings: [{ category: "HARM", probability: "HIGH" }, { category: "B" }] } }],
        truncated: [candidate([{ text: "ha" }])],
        empty: [],
        errorChunk: [{ error: { code: 503, message: "Unavailable", status: "UNAVAILABLE" } }],
    },
};

const failure = (status, body, headers) => ({ status, body: typeof body === "string" ? body : JSON.stringify(body), headers });
export const failures = {
    http401: failure(401, { error: { message: "Bad key", type: "invalid_request_error", code: "invalid_api_key" } }),
    http400Text: failure(400, "plain words", { "Content-Type": "text/plain" }),
    http404Empty: failure(404, ""),
    http400Other: failure(400, '{ "detail": "nothing here" }'),
    http429Raw: failure(429, { error: { message: "Provider returned error", code: 429, metadata: { raw: "rate limited upstream", provider_name: "x" } } }),
    http400NoMessage: failure(400, { error: { code: 7 } }),
    http400String: failure(400, { error: "just text" }),
};
