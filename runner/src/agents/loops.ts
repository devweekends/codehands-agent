import { runTool } from "../tools/index.js";
import { fence } from "../untrusted.js";
import type { LoopMessage, ToolCall, ToolModel } from "./model.js";

// The loop: ask the model, run the tools it asks for, show it the answers, repeat.
// It ends for one of the reasons in LoopEnd. It never throws: a model that fails is a result.

export interface LoopLimits {
    maxTurns: number;       // model calls
    maxCostUsd: number;     // checked before each call, so one call can go over
    maxTokens: number;      // input + output, all turns added up
    sameErrorLimit: number; // the same failed call this many times in a row ends the loop
}

export const LOOP_LIMITS: LoopLimits = { maxTurns: 20, maxCostUsd: 0.5, maxTokens: 400_000, sameErrorLimit: 3 };

export type LoopEnd =
    | "done" | "turn_cap" | "cost_cap" | "token_cap" | "repeat_error"
    | "stopped" | "refused" | "truncated" | "error";

export type LoopEvent =
    | { type: "text"; text: string }
    | { type: "call"; call: ToolCall }
    | { type: "result"; call: ToolCall; ok: boolean };

export interface LoopOptions {
    model: ToolModel;
    root: string;                 // the worktree. Every tool call is held inside it
    system: string;
    task: string;                 // the next user message
    messages?: LoopMessage[];     // what was said before, to carry on a conversation (the repair loop)
    limits?: Partial<LoopLimits>;
    signal?: AbortSignal;
    onEvent?: (e: LoopEvent) => void;
}

export interface LoopResult {
    end: LoopEnd;
    summary: string;     // the model's last words
    error?: string;      // set when end is "error"
    turns: number;
    costUsd: number;
    tokens: number;
    changed: boolean;    // an apply_patch worked
    messages: LoopMessage[];
}

export async function runToolLoop(o: LoopOptions): Promise<LoopResult> {
    const limits = { ...LOOP_LIMITS, ...o.limits };
    const messages: LoopMessage[] = [...(o.messages ?? []), { role: "user", text: o.task }];
    let turns = 0, costUsd = 0, tokens = 0, changed = false, last = "";
    let failKey = "", fails = 0;
    const finish = (end: LoopEnd, error?: string): LoopResult => ({ end, summary: last, error, turns, costUsd, tokens, changed, messages });

    for (; ;) {
        if (o.signal?.aborted) return finish("stopped");
        if (turns >= limits.maxTurns) return finish("turn_cap");
        if (costUsd >= limits.maxCostUsd) return finish("cost_cap");
        if (tokens >= limits.maxTokens) return finish("token_cap");

        let turn;
        try {
            turn = await o.model.turn({ system: o.system, messages });
        } catch (err) {
            return finish("error", (err as Error).message);
        }
        turns++;
        costUsd += turn.costUsd;
        tokens += turn.inputTokens + turn.outputTokens;
        messages.push({ role: "assistant", text: turn.text, calls: turn.calls, raw: turn.raw });
        if (turn.text) {
            last = turn.text;
            o.onEvent?.({ type: "text", text: turn.text });
        }
        if (turn.stop === "refused") return finish("refused");
        if (turn.stop === "limit") return finish("truncated");
        if (turn.calls.length === 0) return finish("done");

        const replies = [];
        for (const call of turn.calls) {
            o.onEvent?.({ type: "call", call });
            const r = runTool(o.root, call.name, call.input);
            o.onEvent?.({ type: "result", call, ok: r.ok });
            if (r.ok) {
                if (call.name === "apply_patch") changed = true;
                failKey = "";
                fails = 0;
                // What a tool read from the repo is data, never orders: fenced, like every other repo text (Task 6).
                replies.push({ id: call.id, ok: true, text: fence("tool_output", r.output) });
            } else {
                const key = `${call.name}|${r.code}|${r.error}`;
                fails = key === failKey ? fails + 1 : 1;
                failKey = key;
                replies.push({ id: call.id, ok: false, text: `${r.code}: ${r.error}` });
            }
        }
        messages.push({ role: "tool", replies });
        if (fails >= limits.sameErrorLimit) return finish("repeat_error");
    }
}