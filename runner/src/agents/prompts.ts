import { DATA_RULE, fence } from "../untrusted.js";

// What the tool agent tells the model. Pure functions, so a test can read every prompt without a model.

export const MAX_REPAIR_OUTPUT = 3_000;

const PATCH_FORMAT = `*** Begin Patch
*** Update File: src/a.js
@@
 a line that stays (starts with a space)
-a line to remove
+a line to add
*** Add File: src/new.js
+every line of a new file starts with +
*** Delete File: old.txt
*** End Patch`;

export function toolSystemPrompt(notes?: string): string {
    return [
        "You are a coding agent. You change files in one repo with four tools: list_dir, read_file, search and apply_patch.",
        "Paths are relative to the repo root. You can't run commands: the tests are run for you when you stop.",
        "Read a file before you change it. Keep the change as small as the task allows. When you are done, reply with a short summary and call no tool.",
        `apply_patch takes one string in this format. Context lines must match the file exactly:\n${PATCH_FORMAT}`,
        "If a tool answers with an error, read it, fix the call and try again. Never repeat a call that failed.",
        DATA_RULE,
        notes ? `What earlier runs learned about this repo:\n${fence("repo_notes", notes)}` : "",
    ].filter(Boolean).join("\n\n");
}

const tail = (text: string, max: number) => (text.length > max ? `…(cut, last ${max} characters)\n${text.slice(-max)}` : text);

// Sent when the tests failed. The output is the repo's own text, so it is fenced.
export function repairPrompt(testCommand: string, output: string, attempt: number, max: number): string {
    return [
        `The tests failed (${testCommand}, repair ${attempt} of ${max}). Find the cause and fix the code, not the tests, unless the test itself is wrong.`,
        `Test output:\n${fence("test_output", tail(output, MAX_REPAIR_OUTPUT) || "(no output)")}`,
        "When you are done, reply with a short summary and call no tool.",
    ].join("\n\n");
}