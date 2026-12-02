import type { RepoProfile } from "../memory/profile.js";
import { runInSandbox, type SandboxOptions, type SandboxResult } from "../runtime/sandbox.js";
import { LOOP_LIMITS, runToolLoop, type LoopEnd, type LoopEvent, type LoopLimits } from "./loops.js";
import type { LoopMessage, ToolModel } from "./model.js";
import { repairPrompt, toolSystemPrompt } from "./prompts.js";
import { initLine, resultLine, textLine, toolResultLine, toolUseLine, type Emit } from "./stream.js";

// implement with our own hands, then the repair loop:
//   loop (model + tools) → run the tests in the Task 3 box → failed? show the model the output, loop again (at most twice)
// Everything it does is printed as stream-json lines through emit(), so the runner can run it like Claude Code.
// One rule, the same as the engine's: once a change exists, nothing after it throws it away.

export interface ToolAgentOptions {
    root: string;                  // the worktree
    sessionId: string;
    modelName: string;             // only for the init line
    model: ToolModel;
    task: string;                  // the engine's implement prompt: the task and the plan
    notes?: string;                // what earlier runs learned
    profile: RepoProfile;
    emit: Emit;
    signal?: AbortSignal;
    sandbox?: (o: SandboxOptions) => Promise<SandboxResult>;  // default runInSandbox
    runsRoot?: string;
    limits?: Partial<LoopLimits>;  // shared by the first loop and every repair
    maxRepairs?: number;           // default 2
}

export interface ToolAgentResult {
    ok: boolean;
    summary: string;
    costUsd: number;
    turns: number;
    repairs: number;
    tests: "passed" | "failed" | "not_run";
}

const WHY: Record<Exclude<LoopEnd, "done">, string> = {
    turn_cap: "it used all its turns",
    cost_cap: "it reached its cost limit",
    token_cap: "it reached its token limit",
    repeat_error: "it kept making the same failing call",
    stopped: "it was stopped",
    refused: "the model declined to continue",
    truncated: "the model's answer was cut off",
    error: "the model call failed",
};

export async function runToolAgent(o: ToolAgentOptions): Promise<ToolAgentResult> {
    const started = Date.now();
    const limits = { ...LOOP_LIMITS, ...o.limits };
    const maxRepairs = o.maxRepairs ?? 2;
    const sandbox = o.sandbox ?? runInSandbox;
    const system = toolSystemPrompt(o.notes);
    o.emit(initLine(o.sessionId, o.modelName, o.root));

    const onEvent = (e: LoopEvent) => {
        if (e.type === "text") o.emit(textLine(e.text));
        else if (e.type === "call") o.emit(toolUseLine(e.call.id, e.call.name, e.call.input));
    };

    let turns = 0, costUsd = 0, tokens = 0, repairs = 0;
    let changed = false;
    let end: LoopEnd = "done";
    let summary = "", errorText = "";
    let tests: ToolAgentResult["tests"] = "not_run";
    let note = "";
    let messages: LoopMessage[] | undefined;
    let task = o.task;

    for (; ;) {
        // The caps are for the whole run, repairs included: what is left is what the next loop gets.
        const left: LoopLimits = {
            maxTurns: limits.maxTurns - turns,
            maxCostUsd: limits.maxCostUsd - costUsd,
            maxTokens: limits.maxTokens - tokens,
            sameErrorLimit: limits.sameErrorLimit,
        };
        const r = await runToolLoop({ model: o.model, root: o.root, system, task, messages, limits: left, signal: o.signal, onEvent });
        turns += r.turns;
        costUsd += r.costUsd;
        tokens += r.tokens;
        changed ||= r.changed;
        end = r.end;
        messages = r.messages;
        if (r.summary) summary = r.summary;
        if (r.error) errorText = r.error;

        if (end !== "done" || !changed) break;
        if (repairs > 0 && !r.changed) break;                 // the repair changed nothing: the same tests would fail the same way
        if (!o.profile.testCommand) { note = "No test command was found, so the tests were not run."; break; }

        const t = await runTests(o, sandbox);
        if (t.error) { note = `The tests could not run (${t.error}).`; break; }  // not a failing test, so nothing to repair
        tests = t.passed ? "passed" : "failed";
        if (t.passed) break;
        if (repairs >= maxRepairs) { note = `The tests still fail after ${maxRepairs} repairs.`; break; }
        repairs++;
        task = repairPrompt(o.profile.testCommand, t.output, repairs, maxRepairs);
    }

    // A change that exists is kept, even if the run ended early. With no change, an early end is a failure.
    let ok = true;
    if (end !== "done") {
        const why = WHY[end];
        if (changed) {
            note = `Stopped early: ${why}. ${note}`.trim();
        } else {
            ok = false;
            summary = end === "error" ? errorText : `No change was made: ${why}.`;
        }
    }
    const text = ok ? [summary, note].filter(Boolean).join("\n\n") : summary;
    o.emit(resultLine({ ok, summary: text, costUsd, turns, durationMs: Date.now() - started, sessionId: o.sessionId }));
    return { ok, summary: text, costUsd, turns, repairs, tests };
}

let testCount = 0;
const MAX_SHOWN = 8_000;

// The tests, in the box. Printed like a command Claude Code ran, so the runner sends command.* and test.result events.
async function runTests(o: ToolAgentOptions, sandbox: NonNullable<ToolAgentOptions["sandbox"]>): Promise<SandboxResult> {
    const id = `tests_${++testCount}`;
    o.emit(toolUseLine(id, "Bash", { command: o.profile.testCommand }));
    let result: SandboxResult;
    try {
        result = await sandbox({ sessionId: o.sessionId, worktree: o.root, profile: o.profile, runsRoot: o.runsRoot });
    } catch (err) {
        // runInSandbox never throws, but a stand-in might.
        result = { command: "", image: "", passed: false, exitCode: null, timedOut: false, oomKilled: false, durationMs: 0, output: "", outputTruncated: false, error: "sandbox.failed", message: (err as Error).message };
    }
    o.emit(toolResultLine(id, result.error ? `${result.error}: ${result.message ?? ""}` : result.output.slice(-MAX_SHOWN), !result.passed));
    return result;
}