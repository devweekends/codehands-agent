// What the tool loop needs from a model: one turn in, one turn out. The loop never knows which company's
// API is behind it. Tests use createScriptedModel(), real runs use createAnthropicToolModel() or createOpenAiStyleToolModel().

export interface ToolCall { id: string; name: string; input: unknown }
export interface ToolReply { id: string; ok: boolean; text: string }

// The conversation, in our own shape. An adapter turns it into whatever its API wants.
export type LoopMessage =
    | { role: "user"; text: string }
    | { role: "assistant"; text: string; calls: ToolCall[]; raw?: unknown } // raw: the API's own reply, sent back unchanged
    | { role: "tool"; replies: ToolReply[] };

export interface TurnRequest { system: string; messages: LoopMessage[] }

// end: the model has nothing more to do · tools: it wants tools run · limit: its answer was cut off · refused: it declined
export type TurnStop = "end" | "tools" | "limit" | "refused";

export interface Turn {
    text: string;
    calls: ToolCall[];
    stop: TurnStop;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    raw?: unknown;
}

export interface ToolModel {
    turn(req: TurnRequest): Promise<Turn>;
}

// Plays back a script, one entry per turn. An Error entry makes that turn fail.
// requests keeps a copy of every request, so a test can read what the model was shown.
export function createScriptedModel(script: (Partial<Turn> | Error)[]): ToolModel & { requests: TurnRequest[] } {
    const queue = [...script];
    const requests: TurnRequest[] = [];
    return {
        requests,
        async turn(req) {
            requests.push(structuredClone(req));
            const next = queue.shift();
            if (!next) throw new Error("the scripted model has no more turns");
            if (next instanceof Error) throw next;
            const calls = next.calls ?? [];
            return { text: "", stop: calls.length ? "tools" : "end", inputTokens: 0, outputTokens: 0, costUsd: 0, ...next, calls };
        },
    };
}

let counter = 0;
// A tool call for a script: call("read_file", { path: "a.js" }).
export const call = (name: string, input: unknown, id = `call_${++counter}`): ToolCall => ({ id, name, input });