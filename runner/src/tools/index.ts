import { cut, listDir, readFile, search } from "./files.js";
import { applyPatch } from "./patch.js";
import { ToolError, type ToolErrorCode } from "./workspace.js";

export { ToolError } from "./workspace.js";

// Nothing a tool returns is longer than this, whatever the model asked for. A backstop: each tool cuts
// earlier on its own (read_file at 20,000), so this is bigger than that and no text is cut twice.
export const MAX_TOOL_OUTPUT = 24_000;

export type ToolResult =
  | { ok: true; output: string }
  | { ok: false; code: ToolErrorCode; error: string };

// What a model is told about the tools. Task 8 hands this to the model.
export const TOOLS = [
  { name: "list_dir", description: "List a folder in the repo. path is relative, default '.'", input: { path: "string?" } },
  { name: "read_file", description: "Read one text file in the repo", input: { path: "string" } },
  { name: "search", description: "Find a piece of text in the repo's files. Plain text, not a regex", input: { query: "string", path: "string?", ignoreCase: "boolean?" } },
  { name: "apply_patch", description: "Add, change or delete files with one patch", input: { patch: "string" } },
] as const;

// Never throws: a bad call comes back as { ok: false }, which is what the model reads next.
export function runTool(root: string, name: string, args: unknown): ToolResult {
  try {
    if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ToolError("bad_input", "arguments must be an object");
    const a = args as Record<string, unknown>;
    let output: string;
    switch (name) {
      case "list_dir": output = listDir(root, a.path ?? "."); break;
      case "read_file": output = readFile(root, a.path); break;
      case "search": output = search(root, a.query, a.path ?? ".", a.ignoreCase !== false); break;
      case "apply_patch": output = applyPatch(root, a.patch); break;
      default: throw new ToolError("bad_input", `unknown tool "${String(name).slice(0, 40)}"`);
    }
    return { ok: true, output: cut(output, MAX_TOOL_OUTPUT) };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, code: err.code, error: err.message.slice(0, 300) };
    return { ok: false, code: "failed", error: `the tool failed: ${(err as Error).message.split("\n")[0].slice(0, 200)}` };
  }
}
