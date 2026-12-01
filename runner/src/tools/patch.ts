import { existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_FILE_BYTES, readText } from "./files.js";
import { resolveInside, ToolError } from "./workspace.js";

// The patch format (Codex's, trimmed). A model writes this, we parse it ourselves, so every path
// goes through resolveInside() and nothing a patch says can reach git or a link.
//
//   *** Begin Patch
//   *** Add File: src/new.js
//   +first line
//   *** Update File: src/a.js
//   @@
//    context line
//   -old line
//   +new line
//   *** Delete File: src/old.js
//   *** End Patch

export const MAX_PATCH_CHARS = 200_000;

interface Hunk { oldLines: string[]; newLines: string[] }
type Op =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; hunks: Hunk[] };

const fail = (message: string) => new ToolError("patch_failed", message);

export function parsePatch(text: string): Op[] {
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines[0] !== "*** Begin Patch") throw fail('the patch must start with "*** Begin Patch"');
  if (lines[lines.length - 1] !== "*** End Patch") throw fail('the patch must end with "*** End Patch"');
  const body = lines.slice(1, -1);
  const ops: Op[] = [];
  let i = 0;
  // Every content line has a prefix (space, + or -), so a line that starts with "*** " is always a header.
  const isHeader = (l: string) => l.startsWith("*** ");
  while (i < body.length) {
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(body[i]);
    if (!head) throw fail(`line ${i + 2}: expected "*** Add File:", "*** Update File:" or "*** Delete File:"`);
    const [, verb, path] = head;
    i++;
    const start = i;
    while (i < body.length && !isHeader(body[i])) i++;
    const chunk = body.slice(start, i);
    if (verb === "Delete") {
      if (chunk.length) throw fail(`${path}: a delete has no body`);
      ops.push({ kind: "delete", path });
    } else if (verb === "Add") {
      if (chunk.some((l) => !l.startsWith("+"))) throw fail(`${path}: every line of a new file starts with "+"`);
      ops.push({ kind: "add", path, lines: chunk.map((l) => l.slice(1)) });
    } else {
      const hunks: Hunk[] = [];
      let h: Hunk | undefined;
      for (const l of chunk) {
        if (l.startsWith("@@")) { h = { oldLines: [], newLines: [] }; hunks.push(h); continue; }
        if (!h) { h = { oldLines: [], newLines: [] }; hunks.push(h); }
        if (l.startsWith("+")) h.newLines.push(l.slice(1));
        else if (l.startsWith("-")) h.oldLines.push(l.slice(1));
        else if (l.startsWith(" ")) { h.oldLines.push(l.slice(1)); h.newLines.push(l.slice(1)); }
        else if (l === "") { h.oldLines.push(""); h.newLines.push(""); } // models often drop the space on a blank context line
        else throw fail(`${path}: a line in a hunk starts with a space, "+" or "-"`);
      }
      if (!hunks.length) throw fail(`${path}: an update needs at least one hunk`);
      if (hunks.some((x) => x.oldLines.length === 0)) throw fail(`${path}: every hunk needs a context or "-" line to find its place`);
      ops.push({ kind: "update", path, hunks });
    }
  }
  return ops;
}

function matchesAt(file: string[], find: string[]): number[] {
  const at: number[] = [];
  for (let i = 0; i + find.length <= file.length; i++) {
    if (find.every((l, k) => file[i + k] === l)) at.push(i);
  }
  return at;
}

interface Planned { full: string; action: "write" | "delete"; content?: string; note: string }

// Two phases. Plan: check every path and every hunk, writing nothing. Apply: only if the whole patch is good.
export function applyPatch(root: string, text: unknown): string {
  if (typeof text !== "string" || text === "") throw new ToolError("bad_input", "patch must be a non-empty string");
  if (text.length > MAX_PATCH_CHARS) throw new ToolError("too_large", `the patch is larger than ${MAX_PATCH_CHARS} characters`);
  const ops = parsePatch(text);
  if (!ops.length) throw fail("the patch changes nothing");

  const planned: Planned[] = [];
  const seen = new Set<string>();
  for (const op of ops) {
    const { full, rel } = resolveInside(root, op.path);
    if (seen.has(rel)) throw fail(`${rel} appears twice in one patch`);
    seen.add(rel);
    if (op.kind === "add") {
      if (existsSync(full)) throw fail(`${rel} already exists`);
      const content = op.lines.length ? op.lines.join("\n") + "\n" : "";
      if (content.length > MAX_FILE_BYTES) throw new ToolError("too_large", `${rel} would be larger than ${MAX_FILE_BYTES} bytes`);
      planned.push({ full, action: "write", content, note: `Added ${rel}` });
    } else if (op.kind === "delete") {
      let st;
      try { st = lstatSync(full); } catch { throw new ToolError("not_found", `${rel} doesn't exist`); }
      if (!st.isFile()) throw new ToolError("not_a_file", `${rel} is not a file`);
      planned.push({ full, action: "delete", note: `Deleted ${rel}` });
    } else {
      const original = readText(full, rel);
      const eol = original.includes("\r\n") ? "\r\n" : "\n"; // keep the file's own line endings
      const endsWithEol = original.endsWith("\n");
      const file = original.split(/\r?\n/);
      if (endsWithEol) file.pop();
      op.hunks.forEach((h, n) => {
        const at = matchesAt(file, h.oldLines);
        if (at.length === 0) throw fail(`${rel}: hunk ${n + 1} doesn't match the file. Read the file again and copy the lines exactly`);
        if (at.length > 1) throw fail(`${rel}: hunk ${n + 1} matches ${at.length} places. Add more context lines`);
        file.splice(at[0], h.oldLines.length, ...h.newLines);
      });
      const content = file.join(eol) + (endsWithEol ? eol : "");
      if (content.length > MAX_FILE_BYTES) throw new ToolError("too_large", `${rel} would be larger than ${MAX_FILE_BYTES} bytes`);
      planned.push({ full, action: "write", content, note: `Updated ${rel}` });
    }
  }

  for (const p of planned) {
    if (p.action === "delete") unlinkSync(p.full);
    else { mkdirSync(dirname(p.full), { recursive: true }); writeFileSync(p.full, p.content!); }
  }
  return planned.map((p) => p.note).join("\n");
}
