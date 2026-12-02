// Stand-in for src/agent/cli.ts in tests: the same runToolAgent, but with a scripted model and no Docker.
// It runs as a real child process in the worktree, so the engine, the runner and the parser all do their real work.
// node --import tsx scripted-tool-agent.ts <sessionId>
import { call, createScriptedModel, runToolAgent } from "../../src/index.js";

const patch = ["*** Begin Patch", "*** Update File: a.txt", "@@", " hello", "+world", "*** End Patch"].join("\n");

await runToolAgent({
  root: process.cwd(),
  sessionId: process.argv[2]!,
  modelName: "scripted",
  emit: (line) => process.stdout.write(JSON.stringify(line) + "\n"),
  model: createScriptedModel([
    { calls: [call("read_file", { path: "a.txt" })] },
    { calls: [call("apply_patch", { patch })], costUsd: 0.01 },
    { text: "Added world to a.txt.", costUsd: 0.01 },
  ]),
  task: "add world",
  profile: { language: "node", packageManager: "npm", testCommand: "npm test", nodeVersion: "22", needsInstall: false },
  sandbox: async () => ({ command: "npm test", image: "node:22-slim", passed: true, exitCode: 0, timedOut: false, oomKilled: false, durationMs: 5, output: "# pass 1", outputTruncated: false }),
});