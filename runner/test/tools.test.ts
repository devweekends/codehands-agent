import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MATCHES, MAX_READ_CHARS } from "../src/tools/files.js";
import { MAX_TOOL_OUTPUT, runTool } from "../src/tools/index.js";
import { resolveInside, ToolError, type ToolErrorCode } from "../src/tools/workspace.js";

let tmp: string;   // holds the repo and a "secret" next to it
let repo: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tools-"));
  repo = join(tmp, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.js"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(tmp, "secret.txt"), "TOP SECRET\n");
  writeFileSync(join(repo, ".env"), "KEY=abc\n");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// The code a refusal comes with, so a test says *why* it was refused, not just that it was.
function codeOf(fn: () => unknown): ToolErrorCode | "no error" {
  try { fn(); return "no error"; } catch (e) { return e instanceof ToolError ? e.code : (`threw ${e}` as never); }
}

// Links need a privilege on some Windows setups. A test that can't make one says so and stops.
function link(target: string, path: string, ctx: { skip: (note?: string) => never }): void {
  try { symlinkSync(target, path, "junction"); } catch { ctx.skip("can't create a link on this machine"); }
}

describe("the workspace boundary", () => {
  it("lets a normal relative path through", () => {
    expect(resolveInside(repo, "src/a.js").rel).toBe("src/a.js");
    expect(resolveInside(repo, "src/new-file.js").rel).toBe("src/new-file.js"); // not there yet is fine
    expect(resolveInside(repo, ".").rel).toBe("");
  });

  it("refuses ../secret and every way of writing it", () => {
    for (const p of ["../secret.txt", "src/../../secret.txt", "src/../..", "./../secret.txt"]) {
      expect(codeOf(() => resolveInside(repo, p)), p).toBe("outside_workspace");
    }
  });

  it("refuses absolute paths, Windows drive and UNC forms, and odd input", () => {
    expect(codeOf(() => resolveInside(repo, join(tmp, "secret.txt")))).toBe("outside_workspace");
    for (const p of ["/etc/passwd", "\\Windows", "C:\\Windows\\win.ini", "c:foo", "\\\\server\\share\\x"]) {
      expect(codeOf(() => resolveInside(repo, p)), p).toBe("outside_workspace");
    }
    for (const p of ["a.txt:hidden", "a\0b", "", "   ", 5, null, undefined]) {
      expect(codeOf(() => resolveInside(repo, p as never)), String(p)).toBe("bad_input");
    }
  });

  it("refuses a link that leads out of the repo, for a file and for a folder", (ctx) => {
    link(tmp, join(repo, "escape"), ctx);                                      // repo/escape -> the folder next to the repo
    expect(codeOf(() => resolveInside(repo, "escape"))).toBe("outside_workspace");
    expect(codeOf(() => resolveInside(repo, "escape/secret.txt"))).toBe("outside_workspace");
    expect(codeOf(() => resolveInside(repo, "escape/brand-new.txt"))).toBe("outside_workspace"); // writing through it
  });

  it("refuses .env, .env.local and a trailing-dot disguise, but reads .env.example", () => {
    for (const p of [".env", ".env.local", ".ENV", "src/.env.production", ".env.", ".env "]) {
      expect(codeOf(() => resolveInside(repo, p)), p).toBe("protected");
    }
    expect(codeOf(() => resolveInside(repo, ".env.example"))).toBe("no error");
    expect(codeOf(() => resolveInside(repo, "environment.ts"))).toBe("no error");
  });

  it("refuses .git and .claude (a hook in either runs on the host)", () => {
    for (const p of [".git/config", ".git", ".GIT/hooks/pre-commit", ".claude/settings.json", "src/.claude/x"]) {
      expect(codeOf(() => resolveInside(repo, p)), p).toBe("protected");
    }
  });
});

describe("read_file, list_dir, search", () => {
  it("reads a file, and cuts a huge one with a note instead of sending all of it", () => {
    expect(runTool(repo, "read_file", { path: "src/a.js" })).toEqual({ ok: true, output: "const a = 1;\nconst b = 2;\n" });
    writeFileSync(join(repo, "big.txt"), "x".repeat(MAX_READ_CHARS + 5_000));
    const r = runTool(repo, "read_file", { path: "big.txt" });
    expect(r.ok && r.output.length).toBeLessThan(MAX_READ_CHARS + 100);
    expect(r.ok && r.output).toContain("…(cut: 5000 more characters)");
  });

  it("refuses a binary file, a folder, a missing file and .env", () => {
    writeFileSync(join(repo, "pic.bin"), Buffer.from([1, 2, 0, 3]));
    const code = (args: unknown) => { const r = runTool(repo, "read_file", args); return r.ok ? "ok" : r.code; };
    expect(code({ path: "pic.bin" })).toBe("binary");
    expect(code({ path: "src" })).toBe("not_a_file");
    expect(code({ path: "nope.js" })).toBe("not_found");
    expect(code({ path: ".env" })).toBe("protected");
    expect(code({ path: "../secret.txt" })).toBe("outside_workspace");
  });

  it("lists a folder without .git, .claude, node_modules, .env or links", (ctx) => {
    for (const d of [".git", ".claude", "node_modules"]) mkdirSync(join(repo, d));
    writeFileSync(join(repo, ".env.example"), "KEY=\n");
    link(tmp, join(repo, "escape"), ctx);
    expect(runTool(repo, "list_dir", {})).toEqual({ ok: true, output: ".env.example\nsrc/" });
  });

  it("searches plain text, skips secrets and binaries, and stops at the match cap", () => {
    writeFileSync(join(repo, "notes.md"), "the SECRET is in .env\n");
    writeFileSync(join(repo, "bin.dat"), Buffer.from("SECRET\0SECRET"));
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "dep.js"), "SECRET\n");
    const r = runTool(repo, "search", { query: "secret" });
    expect(r).toEqual({ ok: true, output: "notes.md:1: the SECRET is in .env" }); // not .env, bin.dat or node_modules

    writeFileSync(join(repo, "many.txt"), "hit\n".repeat(MAX_MATCHES + 20));
    const many = runTool(repo, "search", { query: "hit" });
    expect(many.ok && many.output.split("\n")).toHaveLength(MAX_MATCHES + 1); // 50 matches and the "stopped" line
    expect(many.ok && many.output).toContain(`stopped after ${MAX_MATCHES} matches`);
    expect(runTool(repo, "search", { query: "(a+)+$" })).toEqual({ ok: true, output: "(no matches)" }); // text, not a regex
  });
});

describe("apply_patch", () => {
  const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
  const read = (p: string) => readFileSync(join(repo, p), "utf8");

  it("changes a file, adds one and deletes one", () => {
    writeFileSync(join(repo, "old.txt"), "bye\n");
    const r = runTool(repo, "apply_patch", {
      patch: patch(
        "*** Update File: src/a.js", "@@", " const a = 1;", "-const b = 2;", "+const b = 3;",
        "*** Add File: src/deep/new.js", "+export const n = 1;",
        "*** Delete File: old.txt",
      ),
    });
    expect(r).toEqual({ ok: true, output: "Updated src/a.js\nAdded src/deep/new.js\nDeleted old.txt" });
    expect(read("src/a.js")).toBe("const a = 1;\nconst b = 3;\n");
    expect(read("src/deep/new.js")).toBe("export const n = 1;\n");
    expect(existsSync(join(repo, "old.txt"))).toBe(false);
  });

  it("keeps a CRLF file CRLF, and a missing final newline missing", () => {
    writeFileSync(join(repo, "win.txt"), "one\r\ntwo\r\nthree");
    runTool(repo, "apply_patch", { patch: patch("*** Update File: win.txt", "@@", "-two", "+TWO") });
    expect(read("win.txt")).toBe("one\r\nTWO\r\nthree");
  });

  it("writes nothing when one path in the patch is bad", () => {
    const before = read("src/a.js");
    const r = runTool(repo, "apply_patch", {
      patch: patch("*** Update File: src/a.js", "@@", "-const a = 1;", "+const a = 99;", "*** Add File: ../escaped.txt", "+pwned"),
    });
    expect(r).toMatchObject({ ok: false, code: "outside_workspace" });
    expect(read("src/a.js")).toBe(before);                       // the good part was not applied either
    expect(existsSync(join(tmp, "escaped.txt"))).toBe(false);
  });

  it("refuses to touch .env, .git or .claude, whatever the verb", () => {
    for (const path of [".env", ".git/config", ".claude/settings.json"]) {
      for (const body of [["*** Add File: " + path, "+x"], ["*** Delete File: " + path], ["*** Update File: " + path, "@@", "-a", "+b"]]) {
        expect(runTool(repo, "apply_patch", { patch: patch(...body) }), body[0]).toMatchObject({ ok: false, code: "protected" });
      }
    }
    expect(read(".env")).toBe("KEY=abc\n");
  });

  it("can't write through a link, or add over a file that exists", (ctx) => {
    link(tmp, join(repo, "escape"), ctx);
    expect(runTool(repo, "apply_patch", { patch: patch("*** Add File: escape/pwned.txt", "+x") })).toMatchObject({ ok: false, code: "outside_workspace" });
    expect(existsSync(join(tmp, "pwned.txt"))).toBe(false);
    expect(runTool(repo, "apply_patch", { patch: patch("*** Add File: src/a.js", "+x") })).toMatchObject({ ok: false, code: "patch_failed" });
  });

  it("says why a hunk failed, and changes nothing", () => {
    writeFileSync(join(repo, "twice.txt"), "x\nsame\nsame\n");
    const miss = runTool(repo, "apply_patch", { patch: patch("*** Update File: src/a.js", "@@", "-const z = 0;", "+const z = 1;") });
    expect(miss).toMatchObject({ ok: false, code: "patch_failed" });
    expect(!miss.ok && miss.error).toContain("doesn't match");
    const dup = runTool(repo, "apply_patch", { patch: patch("*** Update File: twice.txt", "@@", "-same", "+diff") });
    expect(!dup.ok && dup.error).toContain("matches 2 places");
    expect(read("twice.txt")).toBe("x\nsame\nsame\n");
  });

  it("refuses a badly formed patch", () => {
    for (const bad of ["", "hello", "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y", patch("*** Delete File: src/a.js", "-oops"), patch("*** Add File: n.txt", "no plus")]) {
      expect(runTool(repo, "apply_patch", { patch: bad })).toMatchObject({ ok: false });
    }
    expect(read("src/a.js")).toBe("const a = 1;\nconst b = 2;\n");
  });
});

describe("runTool never throws and never returns too much", () => {
  it("turns bad calls into an { ok: false } the model can read", () => {
    expect(runTool(repo, "rm_rf", {})).toMatchObject({ ok: false, code: "bad_input" });
    expect(runTool(repo, "read_file", null)).toMatchObject({ ok: false, code: "bad_input" });
    expect(runTool(repo, "read_file", [])).toMatchObject({ ok: false, code: "bad_input" });
    expect(runTool(repo, "read_file", {})).toMatchObject({ ok: false, code: "bad_input" });
    expect(runTool(join(tmp, "no-such-repo"), "list_dir", {})).toMatchObject({ ok: false, code: "failed" });
  });

  it("caps the output of every tool, even a list of 5,000 files", () => {
    mkdirSync(join(repo, "many"));
    for (let i = 0; i < 400; i++) writeFileSync(join(repo, "many", `${"f".repeat(60)}-${i}.txt`), "needle\n".repeat(3));
    const list = runTool(repo, "list_dir", { path: "many" });
    expect(list.ok && list.output).toContain("…and 200 more");
    const found = runTool(repo, "search", { query: "needle" });
    expect(found.ok && found.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT + 100);
  });
});
