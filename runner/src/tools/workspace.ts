import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

// The workspace boundary: every tool turns the model's path into a real path through resolveInside(),
// and nothing else in tools/ touches the disk with a path the model wrote.

export type ToolErrorCode =
  | "bad_input" | "outside_workspace" | "protected" | "not_found" | "not_a_file"
  | "not_a_directory" | "too_large" | "binary" | "patch_failed" | "failed";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

// Never read or written by a tool. .git and .claude hold commands that run on the host (hooks), see Task 6.
const PROTECTED_DIRS = new Set([".git", ".claude"]);
const SECRET_FILE = /^\.env(\..+)?$/i;           // .env, .env.local, .env.production
const SAFE_ENV = /\.(example|sample|template)$/i; // .env.example is meant to be read

// Windows drops trailing dots and spaces from a name, so ".env." is the file ".env".
export function isProtectedName(segment: string): boolean {
  const name = segment === "." || segment === ".." ? segment : segment.replace(/[. ]+$/, "");
  if (PROTECTED_DIRS.has(name.toLowerCase())) return true;
  return SECRET_FILE.test(name) && !SAFE_ENV.test(name);
}

function isInside(rootReal: string, path: string): boolean {
  const rel = relative(rootReal, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

export interface Resolved {
  rootReal: string; // the workspace, with every link resolved
  full: string;     // the real place on disk
  rel: string;      // the path as shown to the model: relative, "/" separators, "" for the root
}

export function resolveInside(root: string, input: unknown): Resolved {
  if (typeof input !== "string" || input.trim() === "") throw new ToolError("bad_input", "path must be a non-empty string");
  if (input.includes("\0")) throw new ToolError("bad_input", "path has a NUL character");
  if (isAbsolute(input) || input.startsWith("/") || input.startsWith("\\") || /^[a-zA-Z]:/.test(input)) {
    throw new ToolError("outside_workspace", "use a path relative to the repo, not an absolute one");
  }
  if (input.includes(":")) throw new ToolError("bad_input", "':' is not allowed in a path");

  const rootReal = realpathSync(root);
  const full = resolve(rootReal, input);
  if (!isInside(rootReal, full)) throw new ToolError("outside_workspace", "that path is outside the repo");
  const rel = relative(rootReal, full);

  const segments = rel === "" ? [] : rel.split(sep);
  if (segments.some(isProtectedName)) throw new ToolError("protected", `${segments.join("/")} is protected and can't be used`);

  // Links: find the deepest part of the path that exists, resolve it, and check where it really is.
  // A link out of the repo, or a folder that is one, is caught here even when the file doesn't exist yet.
  let probe = full;
  for (;;) {
    try { lstatSync(probe); break; } catch {
      const up = dirname(probe);
      if (up === probe) break;
      probe = up;
    }
  }
  if (!isInside(rootReal, realpathSync(probe))) throw new ToolError("outside_workspace", "that path goes through a link out of the repo");
  if (probe === full && lstatSync(full).isSymbolicLink()) throw new ToolError("outside_workspace", "links are not followed");

  return { rootReal, full, rel: segments.join("/") };
}
