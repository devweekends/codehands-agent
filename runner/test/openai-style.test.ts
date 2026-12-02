import { describe, expect, it } from "vitest";
import { createOpenAiStyleToolModel, toChatMessages, toChatTools } from "../src/agents/openai-style.js";
import { providerFailure } from "../src/agents/provider-status.js";

// A stand-in for fetch: remembers the request, answers with the status and JSON it was given.
const fake = (body: unknown, status = 200) => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response(typeof body === "string" ? body : JSON.stringify(body), { status }))) as unknown as typeof globalThis.fetch;
    return { seen, fetch };
};
const reply = (message: object, finish_reason = "stop", usage: object = { prompt_tokens: 1000, completion_tokens: 500 }) =>
    ({ choices: [{ message: { role: "assistant", ...message }, finish_reason }], usage });
const ask = { system: "sys", messages: [{ role: "user" as const, text: "go" }] };

describe("the OpenAI-style adapter", () => {
    it("describes our tools the way this API wants them", () => {
        const tools = toChatTools();
        expect(tools.map((t) => t.function.name)).toEqual(["list_dir", "read_file", "search", "apply_patch"]);
        expect(tools[1]).toMatchObject({ type: "function", function: { parameters: { type: "object", required: ["path"], additionalProperties: false } } });
        expect(tools[0]!.function.parameters.required).toEqual([]);
    });

    it("builds the messages: system first, one tool message per answer, reasoning kept", () => {
        const raw = { role: "assistant", content: null, reasoning_content: "thinking…", refusal: null, annotations: [], tool_calls: [{ id: "c1", type: "function", function: { name: "list_dir", arguments: "{}" } }] };
        const msgs = toChatMessages("sys", [
            { role: "user", text: "go" },
            { role: "assistant", text: "", calls: [{ id: "c1", name: "list_dir", input: {} }], raw },
            { role: "tool", replies: [{ id: "c1", ok: true, text: "<tool_output>\nsrc/\n</tool_output>" }, { id: "c2", ok: false, text: "protected: nope" }] },
            { role: "assistant", text: "done", calls: [] },
        ]);
        expect(msgs[0]).toEqual({ role: "system", content: "sys" });
        expect(msgs[2]).toEqual({ role: "assistant", content: null, reasoning_content: "thinking…", tool_calls: raw.tool_calls });  // only fields a request may carry
        expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "<tool_output>\nsrc/\n</tool_output>" });
        expect(msgs[4]).toEqual({ role: "tool", tool_call_id: "c2", content: "protected: nope" });
        expect(msgs[5]).toEqual({ role: "assistant", content: "done" });
    });

    it("rebuilds an assistant message that has no raw reply", () => {
        const [, a] = toChatMessages("s", [{ role: "assistant", text: "", calls: [{ id: "c1", name: "read_file", input: { path: "a.js" } }] }]);
        expect(a).toEqual({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] });
    });

    it("sends the right request for each provider", async () => {
        const d = fake(reply({ content: "hi" }));
        await createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek", apiKey: "K", fetch: d.fetch }).turn(ask);
        expect(d.seen[0]!.url).toBe("https://api.deepseek.com/chat/completions");
        expect(d.seen[0]!.init.headers).toMatchObject({ authorization: "Bearer K" });
        const body = JSON.parse(String(d.seen[0]!.init.body));
        expect(body).toMatchObject({ model: "deepseek-flash", max_tokens: 16000 });
        expect(body.tools).toHaveLength(4);
        expect(body).not.toHaveProperty("tool_choice");
        expect(body).not.toHaveProperty("max_completion_tokens");

        const o = fake(reply({ content: "hi" }));
        await createOpenAiStyleToolModel({ model: "some-model", provider: "openai", apiKey: "K", price: { in: 1, cachedIn: 0.1, out: 2 }, fetch: o.fetch }).turn(ask);
        expect(o.seen[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
        expect(JSON.parse(String(o.seen[0]!.init.body))).toMatchObject({ max_completion_tokens: 16000 });
    });

    it("reads a reply: text, tool calls, tokens, cost, stop", async () => {
        const { fetch } = fake(reply(
            { content: "Reading.", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] },
            "tool_calls",
            { prompt_tokens: 3000, completion_tokens: 500, prompt_cache_hit_tokens: 2000 },
        ));
        const turn = await createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek", apiKey: "K", fetch }).turn(ask);
        expect(turn).toMatchObject({ text: "Reading.", stop: "tools", inputTokens: 3000, outputTokens: 500, calls: [{ id: "c1", name: "read_file", input: { path: "a.js" } }] });
        expect(turn.costUsd).toBeCloseTo((1000 * 0.3 + 2000 * 0.006 + 500 * 1.2) / 1_000_000);
    });

    it("reads OpenAI's cached-token field too", async () => {
        const { fetch } = fake(reply({ content: "x" }, "stop", { prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 400 } }));
        const turn = await createOpenAiStyleToolModel({ model: "m", provider: "openai", apiKey: "K", price: { in: 10, cachedIn: 1, out: 0 }, fetch }).turn(ask);
        expect(turn.costUsd).toBeCloseTo((600 * 10 + 400 * 1) / 1_000_000);
    });

    it("passes on arguments that aren't JSON, and treats none as {}", async () => {
        const { fetch } = fake(reply({
            tool_calls: [
                { id: "a", function: { name: "list_dir", arguments: "" } },
                { id: "b", function: { name: "read_file", arguments: '{"path": ' } },
            ]
        }, "tool_calls"));
        const turn = await createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek", apiKey: "K", fetch }).turn(ask);
        expect(turn.calls.map((c) => c.input)).toEqual([{}, '{"path": ']);
    });

    it("maps why the answer stopped, and refuses a reason it doesn't know", async () => {
        const stop = async (finish: string) => (await createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek", apiKey: "K", fetch: fake(reply({ content: "x" }, finish)).fetch }).turn(ask)).stop;
        expect(await stop("stop")).toBe("end");
        expect(await stop("length")).toBe("limit");
        expect(await stop("content_filter")).toBe("refused");
        await expect(stop("insufficient_system_resource")).rejects.toThrow(/ended the answer early/);
    });

    it("turns an HTTP error into the text the app already understands", async () => {
        // The text of the error the adapter throws for an HTTP status.
        const errorFor = (status: number, body: string) =>
            createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek", apiKey: "K", fetch: fake(body, status).fetch }).turn(ask)
                .then(() => "no error", (e: Error) => e.message);
        const e429 = await errorFor(429, '{"error":{"message":"Rate Limit Reached"}}');
        expect(e429).toMatch(/^API Error: 429/);
        expect(providerFailure(e429)).toMatchObject({ state: "rate_limited", code: 429 });
        expect(providerFailure(await errorFor(402, "Insufficient Balance"))).toMatchObject({ state: "subscription_inactive" });
        expect(providerFailure(await errorFor(401, "Authentication Fails"))).toMatchObject({ state: "auth_expired" });
        expect(providerFailure(await errorFor(503, "Server Overloaded"))).toMatchObject({ state: "down" });
    });

    it("refuses to start without a price or a key", () => {
        expect(() => createOpenAiStyleToolModel({ model: "gpt-x", provider: "openai", apiKey: "K" })).toThrow(/no price/);
        const saved = process.env.DEEPSEEK_API_KEY;
        delete process.env.DEEPSEEK_API_KEY;
        try {
            const e = (() => { try { createOpenAiStyleToolModel({ model: "deepseek-flash", provider: "deepseek" }); } catch (x) { return (x as Error).message; } })();
            expect(e).toBe("invalid api key: DEEPSEEK_API_KEY is not set");
            expect(providerFailure(e)).toMatchObject({ state: "auth_expired" });
        } finally {
            if (saved !== undefined) process.env.DEEPSEEK_API_KEY = saved;
        }
    });
});