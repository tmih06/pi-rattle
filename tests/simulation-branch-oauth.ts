import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { createHarness } from "../harness.ts";

describe("issue #11520 SDK summary OAuth auth", () => {
    it("lets the runtime resolve stored OAuth for branch summaries", async () => {
        const harness = await createHarness();
        const { session, sessionManager, authStorage } = harness;
        const provider = "oauth-only-provider";
        const model = { ...harness.models[0], provider, id: "oauth-model", api: "openai-completions" as const };
        const credential = { type: "oauth" as const, access: "oauth-access", refresh: "refresh", expires: Date.now() + 3_600_000 };
        await authStorage.modify(provider, async () => credential);
        let oauthResolutions = 0;
        const keys: Array<string | undefined> = [];
        session.modelRuntime.registerProvider(provider, {
            baseUrl: model.baseUrl,
            api: model.api,
            apiKey: "UNUSED_ENV_KEY",
            oauth: {
                name: "Subscription",
                login: async () => credential,
                refreshToken: async (current) => current,
                getApiKey: (current) => {
                    oauthResolutions++;
                    return current.access;
                },
            },
            models: [model],
            streamSimple: (requestModel, _context, options) => {
                keys.push(options?.apiKey);
                const stream = createAssistantMessageEventStream();
                stream.end({ ...assistantMsg("branch summary text"), api: requestModel.api,
                    provider: requestModel.provider, model: requestModel.id });
                return stream;
            },
        });
        await session.setModel(model);
        const priorResolutions = oauthResolutions;
        const targetId = sessionManager.appendMessage(userMsg("first branch"));
        sessionManager.appendMessage(assistantMsg("first reply"));
        sessionManager.appendMessage(userMsg("abandoned branch work"));
        sessionManager.appendMessage(assistantMsg("abandoned reply"));

        const result = await session.navigateTree(targetId, { summarize: true });

        expect(result.summaryEntry?.summary).toContain("branch summary text");
        expect(keys).toEqual(["oauth-access"]);
        expect(oauthResolutions).toBe(priorResolutions + 1);
    });
});
