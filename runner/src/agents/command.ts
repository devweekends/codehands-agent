import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { StartOptions } from "@codehands/contracts";

// How the runner starts the tool agent: the same { file, args } it gives for `claude`.
// Pass these to createRunner() and the engine's implement step uses our own hands.
//   createRunner({ agentCommand: toolAgentCommand(), resumeCommand: toolAgentResumeCommand() })

export interface ToolAgentCommandOptions {
    runsRoot?: string;  // where the test step's result files go, when it isn't ~/.codehands/runs
}

// Running from src/ (tsx), or from dist/ (tsc). The program starts in the worktree, so tsx must be named by its full path.
const fromSource = import.meta.url.endsWith(".ts");
const cli = fileURLToPath(new URL(fromSource ? "./cli.ts" : "./cli.js", import.meta.url));

export function toolAgentArgs(o: StartOptions, prompt: string, notes: string | undefined, { runsRoot }: ToolAgentCommandOptions): string[] {
    const runtime = fromSource ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [];  // only looked up when a run starts
    const args = [...runtime, cli, "--prompt", prompt, "--session-id", o.sessionId, "--model", o.model ?? "claude-sonnet-5-5", "--budget-usd", String(o.budgetUsd ?? 0.5)];
    if (notes) args.push("--notes", notes);
    if (runsRoot) args.push("--runs-root", runsRoot);
    return args;
}

export const toolAgentCommand = (opts: ToolAgentCommandOptions = {}) =>
    (o: StartOptions, notes?: string) => ({ file: process.execPath, args: toolAgentArgs(o, o.prompt, notes, opts) });

// There is no saved conversation to pick up, so a resume starts a new one on the same files.
// The change so far is in the worktree: the model is told to look before it edits.
export const toolAgentResumeCommand = (opts: ToolAgentCommandOptions = {}) =>
    (o: StartOptions, prompt: string) => ({
        file: process.execPath,
        args: toolAgentArgs(o, `${o.prompt}\n\nThis task was stopped part way, so some of the change may already be in the files. Use list_dir and read_file to see what is there before you edit anything. ${prompt}`, undefined, opts),
    });