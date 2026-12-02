import { TOOLS } from "../tools/index.js";
import type { LoopMessage, ToolModel, Turn, TurnStop } from "./model.js";

// An adapter for APIs that speak OpenAI's "chat completions" format: OpenAI itself, DeepSeek, and many others.
// It uses plain fetch, so there is no new dependency. Everything else in the loop is unchanged.

// US dollars per million tokens: a fresh input token, an input token served from the provider's cache, an output token.
export interface Price { in: number; cachedIn: number; out: number }

// DeepSeek's page lists a peak and an off-peak price. These are the PEAK ones (the higher), so the cost cap errs on the safe side.
// Read from api-docs.deepseek.com/quick_start/pricing on 2026-12-02. The page shows no date and doesn't name the currency.
export const DEEPSEEK_PRICES: Record<string, Price> = {
    "deepseek-flash": { in: 0.3, cachedIn: 0.006, out: 1.2 },
    "deepseek-v4-pro": { in: 1.32, cachedIn: 0.044, out: 3.96 },
};

export interface ChatProvider {
    baseURL: string;
    keyEnv: string;                                       // the environment variable that holds the key
    tokenParam: "max_tokens" | "max_completion_tokens";   // what this provider calls "the longest answer"
    prices: Record<string, Price>;
    extraBody?: Record<string, unknown>;                  // extra request fields, e.g. a reasoning setting
}

// OpenAI's page states no prices, so its table is empty: you pass `price` yourself.
export const PROVIDERS = {
    openai: { baseURL: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", tokenParam: "max_completion_tokens", prices: {} },
    deepseek: { baseURL: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY", tokenParam: "max_tokens", prices: DEEPSEEK_PRICES },
} satisfies Record<string, ChatProvider>;

// TOOLS says { path: "string?" }. The API wants a JSON Schema. (The same loop as anthropic.ts.)
function schemaOf(input: Record<string, string>) {
    const properties: Record<string, { type: string }> = {};
    const required: string[] = [];
    for (const [key, spec] of Object.entries(input)) {
        properties[key] = { type: spec.replace("?", "") };
        if (!spec.endsWith("?")) required.push(key);
    }
    return { type: "object", properties, required, additionalProperties: false };
}

export function toChatTools() {
    return TOOLS.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: schemaOf(t.input as Record<string, string>) },
    }));
}

interface ChatToolCall { id: string; type?: string; function: { name: string; arguments: string } }
interface ChatAssistant { role?: string; content?: string | null; reasoning_content?: string | null; tool_calls?: ChatToolCall[] }
interface ChatUsage {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;  // OpenAI
    prompt_cache_hit_tokens?: number | null;                           // DeepSeek
}
interface ChatReply { choices?: { message: ChatAssistant; finish_reason: string | null }[]; usage?: ChatUsage }

// This API has a system message, a user message, an assistant message and one "tool" message PER tool answer
// (Anthropic puts all the answers in one message).
export function toChatMessages(system: string, messages: LoopMessage[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [{ role: "system", content: system }];
    for (const m of messages) {
        if (m.role === "user") out.push({ role: "user", content: m.text });
        else if (m.role === "tool") for (const r of m.replies) out.push({ role: "tool", tool_call_id: r.id, content: r.text });
        else out.push(assistantParam(m));
    }
    return out;
}

// Sent back from the provider's own reply, but only the fields a request may carry. reasoning_content is one of them:
// DeepSeek's thinking mode returns a 400 if it is not passed back on a request that has tools.
function assistantParam(m: Extract<LoopMessage, { role: "assistant" }>): Record<string, unknown> {
    const raw = (m.raw ?? {}) as ChatAssistant;
    const calls = raw.tool_calls ?? m.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } }));
    const msg: Record<string, unknown> = { role: "assistant", content: raw.content ?? (m.text || (calls.length ? null : "")) };
    if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: c.function }));
    if (raw.reasoning_content) msg.reasoning_content = raw.reasoning_content;
    return msg;
}

// The model "does not always generate valid JSON" (both providers say so). A string that isn't JSON is passed on as it is:
// runTool answers "arguments must be an object", and the model can fix its call. An empty string means no arguments.
function parseArgs(text: string): unknown {
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch { return text; }
}

const FINISH: Record<string, TurnStop> = { stop: "end", tool_calls: "tools", length: "limit", content_filter: "refused" };

export interface OpenAiStyleOptions {
    model: string;
    provider: keyof typeof PROVIDERS | ChatProvider;
    price?: Price;               // needed when the model isn't in the provider's price table
    apiKey?: string;             // default: the provider's environment variable
    maxTokens?: number;          // per turn. Default 16,000
    timeoutMs?: number;          // per request. Default 3 minutes
    fetch?: typeof fetch;        // tests pass a fake
}

export function createOpenAiStyleToolModel(o: OpenAiStyleOptions): ToolModel {
    const p: ChatProvider = typeof o.provider === "string" ? PROVIDERS[o.provider] : o.provider;
    const price = o.price ?? p.prices[o.model];
    if (!price) throw new Error(`no price for model "${o.model}": pass \`price\` (dollars per million tokens)`);
    const key = o.apiKey ?? process.env[p.keyEnv];
    if (!key) throw new Error(`invalid api key: ${p.keyEnv} is not set`);   // the words Task 6's provider rules look for
    const doFetch = o.fetch ?? fetch;
    const tools = toChatTools();

    return {
        async turn(req): Promise<Turn> {
            const body = {
                model: o.model,
                messages: toChatMessages(req.system, req.messages),
                tools,
                [p.tokenParam]: o.maxTokens ?? 16_000,
                ...p.extraBody,
            };
            const res = await doFetch(`${p.baseURL}/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(o.timeoutMs ?? 180_000),
            });
            const text = await res.text();
            // "API Error: 429 …" is the shape providerFailure() already reads, so the app gets provider.status for free.
            if (!res.ok) throw new Error(`API Error: ${res.status} ${text.slice(0, 300)}`);
            let reply: ChatReply;
            try { reply = JSON.parse(text) as ChatReply; } catch { throw new Error(`API Error: ${res.status} the answer was not JSON: ${text.slice(0, 200)}`); }
            const choice = reply.choices?.[0];
            if (!choice) throw new Error("the provider sent no answer");

            const m = choice.message;
            const calls = (m.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) }));
            const reason = choice.finish_reason ?? "stop";
            const mapped = FINISH[reason];
            if (!mapped) throw new Error(`the provider ended the answer early (${reason})`);

            const u = reply.usage ?? {};
            const prompt = u.prompt_tokens ?? 0;
            const cached = Math.min(prompt, u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
            const output = u.completion_tokens ?? 0;
            return {
                text: m.content ?? "",
                calls,
                stop: calls.length && mapped === "end" ? "tools" : mapped,
                inputTokens: prompt,
                outputTokens: output,
                costUsd: ((prompt - cached) * price.in + cached * price.cachedIn + output * price.out) / 1_000_000,
                raw: m,
            };
        },
    };
}