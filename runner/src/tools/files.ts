import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isProtectedName, resolveInside, ToolError } from "./workspace.js";

export const MAX_READ_CHARS = 20_000;
export const MAX_FILE_BYTES = 1_000_000;
export const MAX_LIST = 200;
export const MAX_MATCHES = 50;
export const MAX_SCAN_FILES = 5_000;
export const MAX_LINE = 200;
const SKIP_DIRS = new Set([".git", ".claude", "node_modules"]);

export function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(cut: ${text.length - max} more characters)` : text;
}

// A file the model may read: a real file, small, and text.
export function readText(full: string, rel: string): string {
  let st;
  try { st = statSync(full); } catch { throw new ToolError("not_found", `${rel} doesn't exist`); }
  if (!st.isFile()) throw new ToolError("not_a_file", `${rel} is not a file`);
  if (st.size > MAX_FILE_BYTES) throw new ToolError("too_large", `${rel} is larger than ${MAX_FILE_BYTES} bytes`);
  const buf = readFileSync(full);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError("binary", `${rel} looks like a binary file`);
  return buf.toString("utf8");
}

export function readFile(root: string, path: unknown): string {
  const { full, rel } = resolveInside(root, path);
  return cut(readText(full, rel), MAX_READ_CHARS);
}

export function listDir(root: string, path: unknown = "."): string {
  const { full, rel } = resolveInside(root, path);
  let entries;
  try { entries = readdirSync(full, { withFileTypes: true }); } catch {
    throw new ToolError("not_a_directory", `${rel || "."} is not a folder`);
  }
  const shown = entries
    .filter((e) => !SKIP_DIRS.has(e.name) && !isProtectedName(e.name) && !e.isSymbolicLink())
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  const lines = shown.slice(0, MAX_LIST);
  if (shown.length > MAX_LIST) lines.push(`…and ${shown.length - MAX_LIST} more`);
  return lines.join("\n") || "(empty)";
}

// Plain text search, not a regex: a model-written regex can hang the process (catastrophic backtracking).
export function search(root: string, query: unknown, path: unknown = ".", ignoreCase = true): string {
  if (typeof query !== "string" || query === "") throw new ToolError("bad_input", "query must be a non-empty string");
  if (query.length > 200) throw new ToolError("bad_input", "query is longer than 200 characters");
  const start = resolveInside(root, path);
  const needle = ignoreCase ? query.toLowerCase() : query;
  const out: string[] = [];
  let scanned = 0;
  let stopped = "";

  function scanFile(p: string): void {
    let text: string;
    try { text = readText(p, ""); } catch { return; } // too big, binary or unreadable: skip it
    const where = relative(start.rootReal, p).split(sep).join("/");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && out.length < MAX_MATCHES; i++) {
      const hay = ignoreCase ? lines[i].toLowerCase() : lines[i];
      if (hay.includes(needle)) out.push(`${where}:${i + 1}: ${lines[i].trim().slice(0, MAX_LINE)}`);
    }
  }

  const stack = [start.full];
  while (stack.length && !stopped) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch {
      scanFile(dir); // the path was one file, not a folder
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1)); // popped in reverse, so files come out A to Z
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name) || isProtectedName(e.name) || e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.isFile()) continue;
      if (++scanned > MAX_SCAN_FILES) { stopped = `stopped after ${MAX_SCAN_FILES} files`; break; }
      scanFile(p);
      if (out.length >= MAX_MATCHES) { stopped = `stopped after ${MAX_MATCHES} matches`; break; }
    }
  }
  if (stopped) out.push(`…(${stopped})`);
  return out.join("\n") || "(no matches)";
}
