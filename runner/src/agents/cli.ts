import { parseArgs } from "node:util";
import { detectRepoProfile } from "../memory/profile.js";
// import { createAnthropicToolModel } from "./anthropic.js";   // delete this line if you skip the Claude adapter
import { createOpenAiStyleToolModel } from "./openai-style.js";
import { resultLine } from "./stream.js";
import { runToolAgent } from "./tools-agent.js";

// The program the runner starts for the implement step (see command.ts). It runs in the worktree, so the
// worktree is process.cwd(). It prints stream-json lines and always ends with a result line, even for a crash.

const { values: v } = parseArgs({
  options: {
    prompt: { type: "string" }, "session-id": { type: "string" }, model: { type: "string" },
    "budget-usd": { type: "string" }, notes: { type: "string" }, "runs-root": { type: "string" },
  },
});

const emit = (line: object) => process.stdout.write(JSON.stringify(line) + "\n");
const started = Date.now();
const sessionId = v["session-id"] ?? "unknown";

// Which API a model name belongs to: "claude-…" → Anthropic, "deepseek-…" → DeepSeek, anything else → OpenAI.
// Every adapter refuses to start without its key, with the words "invalid api key", so Task 6's provider rules
// turn it into provider.status and the app can say "set your key".
function toolModelFor(name: string) {
//   if (name.startsWith("claude-")) {   // delete this branch if you skip the Claude adapter
//     if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) throw new Error("invalid api key: ANTHROPIC_API_KEY is not set");
//     return createAnthropicToolModel({ model: name });
//   }
  return createOpenAiStyleToolModel({ model: name, provider: name.startsWith("deepseek-") ? "deepseek" : "openai" });
}

try {
  const root = process.cwd();
  const modelName = v.model ?? "claude-sonnet-5-5";

  const abort = new AbortController();
  process.on("SIGTERM", () => abort.abort());

  await runToolAgent({
    root, sessionId, modelName, emit,
    model: toolModelFor(modelName),
    task: v.prompt ?? "",
    notes: v.notes,
    profile: await detectRepoProfile(root),
    runsRoot: v["runs-root"],
    limits: { maxCostUsd: Number(v["budget-usd"] ?? 0.5) },
    signal: abort.signal,
  });
} catch (err) {
  emit(resultLine({ ok: false, summary: (err as Error).message, costUsd: 0, turns: 0, durationMs: Date.now() - started, sessionId }));
}