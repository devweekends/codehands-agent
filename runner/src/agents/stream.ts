// The lines the tool agent prints. They have the shape of Claude Code's `--output-format stream-json`, so the
// runner's parser (claude-code.ts) turns them into events with no change to how the runner reads a run.

export type Line = Record<string, unknown>;
export type Emit = (line: Line) => void;

export const initLine = (sessionId: string, model: string, cwd: string): Line =>
  ({ type: "system", subtype: "init", session_id: sessionId, model, cwd, permissionMode: "tools" });

export const textLine = (text: string): Line =>
  ({ type: "assistant", message: { content: [{ type: "text", text }] } });

export const toolUseLine = (id: string, name: string, input: unknown): Line =>
  ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });

export const toolResultLine = (id: string, content: string, isError: boolean): Line =>
  ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });

export const resultLine = (r: { ok: boolean; summary: string; costUsd: number; turns: number; durationMs: number; sessionId: string }): Line => ({
  type: "result",
  subtype: r.ok ? "success" : "error_during_execution",
  is_error: !r.ok,
  result: r.summary,
  total_cost_usd: r.costUsd,
  num_turns: r.turns,
  duration_ms: r.durationMs,
  session_id: r.sessionId,
});