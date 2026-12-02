import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunnerEvent } from "@codehands/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { createCannedModel, createEngine, createMemoryStub, createRunner, toolAgentCommand, type SandboxResult } from "../src/index.js";

// The whole engine with our own hands and no cost: canned thinking, a scripted model inside a real child process,
// and a stand-in box. It is the Task 8 path from the engine down to a commit-ready worktree.
const helper = fileURLToPath(new URL("./helpers/scripted-tool-agent.ts", import.meta.url));
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const tmp = mkdtempSync(join(tmpdir(), "codehands-tools-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();

function makeRepo(): string {
  const repo = mkdtempSync(join(tmp, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "hello\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "r", private: true, scripts: { test: "node -e 0" } }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  return repo;
}

const passing = async (): Promise<SandboxResult> =>
  ({ command: "npm test", image: "node:22-slim", passed: true, exitCode: 0, timedOut: false, oomKilled: false, durationMs: 5, output: "# pass 1", outputTruncated: false });

async function drain(run: AsyncIterable<RunnerEvent>): Promise<RunnerEvent[]> {
  const events: RunnerEvent[] = [];
  for await (const e of run) events.push(e);
  return events;
}

describe("the engine with our own hands", () => {
  it("runs the five steps with the tool agent as the implement step", async () => {
    const runner = createRunner({
      worktreeRoot: join(tmp, "worktrees"), sessionRoot: join(tmp, "sessions"), memory: createMemoryStub(),
      agentCommand: (o) => ({ file: process.execPath, args: ["--import", tsx, helper, o.sessionId] }),
    });
    const engine = createEngine({
      runner, memory: createMemoryStub(), runsRoot: join(tmp, "runs"), sandbox: passing,
      model: createCannedModel({ analyze: "A", plan: "1. add world", review: "VERDICT: approve\nGood." }),
    });
    const repo = makeRepo();
    const sessionId = randomUUID();
    const events = await drain(engine.start({ sessionId, repoPath: repo, prompt: "Add world to a.txt", agent: "codehands" }));

    expect(events.map((e) => e.type).slice(-2)).toEqual(["task.finished", "approval.requested"]);
    expect(events.at(-1)!.payload).toMatchObject({ verdict: "approve", diffStat: expect.stringMatching(/1 file changed/) });
    const fromAgent = events.filter((e) => e.payload.step === "implement");
    expect(fromAgent.map((e) => e.type)).toEqual(expect.arrayContaining(["file.read", "file.changed", "command.started", "test.result"]));
    expect(fromAgent.find((e) => e.type === "file.changed")!.payload).toMatchObject({ path: "a.txt", tool: "apply_patch" });
    expect(events.find((e) => e.type === "step.finished" && e.payload.step === "implement")!.payload).toMatchObject({ ok: true, costUsd: 0.02 });

    const worktree = engine.worktree(sessionId)!;
    // Git on Windows may check the file out with CRLF, and apply_patch keeps whatever a file uses: compare the text only.
    expect(readFileSync(join(worktree, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("hello\nworld\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("hello\n");   // the real repo is untouched until approval

    const { branch } = await engine.approve(sessionId, "add world");
    expect(git(repo, "show", `${branch}:a.txt`).replace(/\r\n/g, "\n")).toBe("hello\nworld");
    expect(existsSync(worktree)).toBe(false);
  }, 60_000);
});

describe("toolAgentCommand", () => {
  it("builds the command the runner runs, from the run's options", () => {
    const { file, args } = toolAgentCommand({ runsRoot: "R" })({ sessionId: "s1", repoPath: "/r", prompt: "do it", agent: "claude-code", model: "claude-haiku-5-5", budgetUsd: 0.25 }, "some notes");
    expect(file).toBe(process.execPath);
    expect(args.slice(args.indexOf("--prompt"))).toEqual(["--prompt", "do it", "--session-id", "s1", "--model", "claude-haiku-5-5", "--budget-usd", "0.25", "--notes", "some notes", "--runs-root", "R"]);
  });
});