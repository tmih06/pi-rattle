import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSimulation } from "./simulation-client.mjs";

const directory = mkdtempSync(join(tmpdir(), "pi-rattle-tools-"));
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const native = new NativeSimulation(binary, directory);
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
    assert.equal(read.structuredContent, content(read));
    writeFileSync(join(directory, "src", "invalid.log"), Uint8Array.of(0x61, 0xff, 0x62));
    const invalid = await run("read", { path: "src/invalid.log" });
    assert.equal(content(invalid), "a\uFFFDb");
    assert.equal(invalid.structuredContent, content(invalid));
    const long = "é".repeat(26 * 1024);
    await run("write", { path: "oversize.log", content: long });
    const oversized = await run("read", { path: "oversize.log" });
    assert.equal(content(oversized), "[Line 1 is 52.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' oversize.log | head -c 51200]");
    assert.equal(oversized.details.truncation.outputLines, 0);
    assert.equal(oversized.details.truncation.totalBytes, 52 * 1024);
    assert.equal(oversized.structuredContent, content(oversized));
    await run("write", { path: "line-limit.log", content: "x\n".repeat(2000) });
    assert.equal(content(await run("read", { path: "line-limit.log" })), "x\n".repeat(2000));
    const byteBound = "x".repeat(51 * 1024 - 1024) + "\n";
    await run("write", { path: "byte-limit.log", content: byteBound });
    const cut = await run("read", { path: "byte-limit.log" });
    assert.equal(cut.details.truncation.truncatedBy, "lines");
    assert.equal(cut.details.truncation.outputBytes, 50 * 1024);
    await run("edit", { path, edits: [{ oldText: "Alpha", newText: "alpha" }, { oldText: "gamma", newText: "GAMMA" }] });
    const edited = await run("edit", { path, edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "GAMMA", newText: "gamma" }] });
    assert.equal(edited.details.firstChangedLine, 1);
    assert.equal(edited.details.diff, "-1 alpha\n+1 ALPHA\n 2 beta\n-3 GAMMA\n+3 gamma");
    await run("edit", { path, edits: [{ oldText: "ALPHA", newText: "alpha" }, { oldText: "gamma", newText: "GAMMA" }] });
    await assert.rejects(run("edit", { path, edits: [{ oldText: "alpha", newText: "bad" }, { oldText: "pha", newText: "worse" }] }),
        /tool execution failed/);
    assert.equal(readFileSync(join(directory, path), "utf8"), "alpha\nbeta\nGAMMA");
    assert.equal(content(await run("ls", {})), "byte-limit.log\nline-limit.log\noversize.log\nsrc/");
    assert.equal(content(await run("grep", { pattern: "BETA", ignoreCase: true })), "src/note.txt:2: beta");
    assert.equal(content(await run("find", { pattern: "*.txt" })), path);
    const isolated = new NativeSimulation(binary, directory, { HOME: directory, PATH: directory });
    try {
        await isolated.hello();
        await isolated.request("init", {});
        assert.equal(content(await isolated.request("tool.run", { name: "find", arguments: { pattern: "*.txt" } })), path);
        assert.equal(content(await isolated.request("tool.run", { name: "grep", arguments: { pattern: "beta" } })), "src/note.txt:2: beta");
        const bin = join(directory, ".pi", "agent", "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "fd"), "#!/bin/sh\nprintf 'managed.txt\\n'\n", { mode: 0o700 });
        assert.equal(content(await isolated.request("tool.run", { name: "find", arguments: { pattern: "*.txt" } })), "managed.txt");
        rmSync(join(directory, ".pi"), { recursive: true });
    } finally {
        await isolated.close();
    }
    const project = join(directory, "src", "Upper[1]");
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "lib"));
    writeFileSync(join(project, "src", "A.ts"), "");
    writeFileSync(join(project, "lib", "b.ts"), "");
    symlinkSync(project, join(directory, "linked-project"));
    assert.equal(content(await run("find", { path: "linked-project", pattern: "./src/**/*.ts" })), "src/A.ts");
    assert.equal(content(await run("find", { path: project, pattern: "upper[1]/**/*.ts" })), "No files found matching pattern");
    assert.equal(content(await run("find", { path: project, pattern: "src/a.ts" })), "src/A.ts");
    const limitedFind = await run("find", { path: project, pattern: "**/*.ts", limit: 1 });
    assert.equal(limitedFind.details.resultLimitReached, 1);
    assert.match(content(limitedFind), /\[1 results limit reached\. Use limit=2 for more, or refine pattern\]$/);
    const bash = await run("bash", { command: "printf stdout; printf stderr >&2; exit 7" });
    assert.equal(content(bash), "stdoutstderr\n\nCommand exited with code 7");
    assert.equal(bash.structuredContent.exit_code, 7);
    assert.equal(typeof bash.structuredContent.wall_time_seconds, "number");
    assert.ok(bash.structuredContent.wall_time_seconds >= 0);
    await assert.rejects(run("bash", { command: "sleep 2", timeout: 0.02 }), /tool execution failed/);
    const ticker = `"${process.execPath}" -e "let i=0; const timer = setInterval(() => { console.log('TICK' + ++i); if (i === 15) clearInterval(timer); }, 20)"`;
    const afterExit = await run("bash", {
        command: `${ticker} & sleep 0.2; printf 'HEAD\\n'; exit`,
        timeout: 2,
    });
    assert.match(content(afterExit), /HEAD/);
    assert.match(content(afterExit), /TICK15/);
    assert.ok(content(afterExit).indexOf("HEAD") < content(afterExit).indexOf("TICK15"));
    const quietAfterExit = await run("bash", { command: "(sleep 1; echo late) & echo DONE; exit", timeout: 0.5 });
    assert.equal(content(quietAfterExit), "DONE\n");
    await native.request("session.open", { path: join(directory, "session.jsonl") });
    const output = [];
    native.onEvent = (event) => {
        if (event.type === "bash_output") {
            assert.equal(event.streamToken, 7);
            output.push(event.delta);
        }
    };
    const execution = await native.request("session.executeBash", { command: "printf hello", stream: true, streamToken: 7 });
    assert.equal(output.join(""), "hello");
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
    output.length = 0;
    const colored = await native.request("session.executeBash", {
        command: "printf 'hel\\033['; sleep 0.1; printf '31mlo\\033[0m\\r'",
        stream: true, streamToken: 7,
    });
    assert.equal(output.join(""), "hello");
    assert.equal(colored.result.output, "hello");
    assert.equal(colored.messages.at(-1).output, "hello");
} finally {
    try { await native.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
}
console.log("Native tools: read, write, edit, ls, grep, find, bash, and process timeout passed; managed and bundled search tools verified");
