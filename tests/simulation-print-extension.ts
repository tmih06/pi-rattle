import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function printWithExtension(factory: (pi: never) => void, messages: string[]) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native release print fixture unavailable");
    const root = await mkdtemp(join(tmpdir(), "pi-rattle-print-extension-"));
    state.cleanups.push(() => rm(root, { recursive: true, force: true }));
    const evidence = { operations: 0, replies: new Set<string>() };
    state.sessions.push(evidence);
    const path = join(root, "fixture.ts");
    await writeFile(path, `const factory: (pi: never) => void = (${factory.toString()});\nexport default factory;\n`);
    await writeFile(join(root, "models.json"), JSON.stringify({ providers: { fixture: {
        api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "offline-test", models: [{ id: "demo" }],
    } } }));
    const child = run(binary, ["--agent-dir", root, "--model", "fixture/demo",
        "--extension", path, "--no-tools", "--no-session", "--mode", "json", ...messages],
        { cwd: root, env: { HOME: root, PATH: "" }, timeout: 4000 });
    child.child.stdin?.end();
    const { stdout } = await child;
    const output = stdout.trim().split("\n").map((line) => JSON.parse(line));
    if (output[0]?.type === "session") {
        evidence.operations++;
        evidence.replies.add("print.session");
    }
    return { exitCode: 0, output };
}
