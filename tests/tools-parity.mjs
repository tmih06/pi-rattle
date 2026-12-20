import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSimulation } from "./simulation-client.mjs";

const directory = mkdtempSync(join(tmpdir(), "pi-rattle-tools-"));
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), directory);
const run = (name, args) => native.request("tool.run", { name, arguments: args });
const content = (result) => result.content[0].text;
const path = "src/note.txt";
try {
    await native.hello();
    await native.request("init", {});
    const write = await run("write", { path, content: "Alpha\nbeta\ngamma" });
    assert.equal(content(write), "Successfully wrote to src/note.txt");
    const read = await run("read", { path, offset: 2, limit: 1 });
    assert.equal(content(read), "beta\n\n[1 more lines in file. Use offset=3 to continue.]");
    await run("edit", { path, edits: [{ oldText: "Alpha", newText: "alpha" }, { oldText: "gamma", newText: "GAMMA" }] });
    await assert.rejects(run("edit", { path, edits: [{ oldText: "alpha", newText: "bad" }, { oldText: "pha", newText: "worse" }] }),
        /tool execution failed/);
    assert.equal(readFileSync(join(directory, path), "utf8"), "alpha\nbeta\nGAMMA");
    assert.equal(content(await run("ls", {})), "src/");
    assert.equal(content(await run("grep", { pattern: "BETA", ignoreCase: true })), "src/note.txt:2: beta");
    assert.equal(content(await run("find", { pattern: "*.txt" })), path);
    const bash = await run("bash", { command: "printf stdout; printf stderr >&2; exit 7" });
    assert.equal(content(bash), "stdoutstderr\n\nCommand exited with code 7");
    assert.equal(bash.structuredContent.exit_code, 7);
    await assert.rejects(run("bash", { command: "sleep 2", timeout: 0.02 }), /tool execution failed/);
    await native.request("session.open", { path: join(directory, "session.jsonl") });
    const execution = await native.request("session.executeBash", { command: "printf hello" });
    assert.deepEqual(execution.result, { output: "hello", exitCode: 0, cancelled: false, truncated: false });
    assert.equal(execution.messages.at(-1).role, "bashExecution");
    assert.deepEqual(execution.session.entries.at(-1).message, execution.messages.at(-1));
    await native.request("session.executeBash", { command: "printf hidden", excludeFromContext: true });
    native.callbacks.set(1, ({ messages }) => {
        assert.equal(messages[0].content[0].text, "Ran `printf hello`\n```\nhello\n```");
        assert.equal(messages.length, 2);
        return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" };
    });
    await native.request("faux.setResponses", [{ callback: 1 }]);
    const prompted = await native.request("session.prompt", ["continue"]);
    assert.equal(prompted.messages.at(-1).content[0].text, "ok");
} finally {
    try { await native.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
}
console.log("Native tools: read, write, edit, ls, grep, find, bash, and process timeout passed");
