import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Exports the same session with pinned Pi and with the native build, and compares the pages byte for byte.
const pi = join(resolve(process.env.PI_ROOT ?? "../pi"), "packages/coding-agent/dist");
const native = resolve(process.env.PI_BINARY ?? "build/pi");
const root = mkdtempSync(join(tmpdir(), "pi-export-parity-"));
const agent = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agent;
const load = (path) => import(pathToFileURL(join(pi, path)).href);
const { exportFromFile } = await load("core/export-html/index.js");
const { initTheme } = await load("modes/interactive/theme/theme.js");
const timestamp = "2026-01-02T03:04:05.678Z";
const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };
const message = (id, parentId, value) => ({ type: "message", id, parentId, timestamp, message: value });
const entries = [
    { type: "session", version: 3, id: "export", timestamp, cwd: root },
    message("a", null, { role: "user", content: "$& $$ <b>\"quoted\" & 'single'</b> 你好 👋🏽", timestamp: 1 }),
    message("b", "a", { role: "assistant", content: [{ type: "text", text: "# reply {{JS}}" }], usage, provider: "p", model: "m",
        api: "a", stopReason: "stop", timestamp: 2 }),
];
try {
    mkdirSync(join(agent, "themes"), { recursive: true });
    const session = join(root, "session.jsonl");
    writeFileSync(session, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-test", models: [{ id: "demo" }] } } }));
    const rpc = ["--agent-dir", agent, "--mode", "rpc", "--model", "fixture/demo", "--session", session, "--no-extensions"];
    initTheme(undefined);
    await exportFromFile(session, { outputPath: join(root, "expected.html") });
    execFileSync(native, ["--agent-dir", agent, "--export", session, join(root, "actual.html")], { cwd: root });
    const page = (name) => readFileSync(join(root, name), "utf8");
    assert.equal(page("actual.html"), page("expected.html"));

    // Every color notation in a user theme, resolved the way Pi resolves it.
    const css = (html) => html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    const base = JSON.parse(readFileSync(join(pi, "modes/interactive/theme/dark.json"), "utf8"));
    const tokens = Object.keys(base.colors);
    const notations = [];
    for (let hue = 0; hue < 360; hue += 23) {
        for (const saturation of [0, 35, 79, 80, 100]) notations.push(`okhsl(${hue} ${saturation}% ${(hue * 7 + saturation) % 101}%)`);
        notations.push(`oklch(${(hue * 3) % 101}% ${(hue % 5) / 10} ${hue}deg)`);
    }
    notations.push("#abc", "#A1b2C3", 0, 15, 16, 99, 231, 232, 255, "");
    let checked = 0;
    while (notations.length) {
        const colors = { ...base.colors };
        for (const token of tokens) if (notations.length) { colors[token] = notations.shift(); checked++; }
        const name = `case-${checked}`;
        const theme = { ...base, name, colors, export: checked % 2 ? undefined : { pageBg: "violet", cardBg: 236 } };
        writeFileSync(join(agent, "themes", `${name}.json`), JSON.stringify(theme));
        writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: name }));
        await exportFromFile(session, { outputPath: join(root, "expected.html"), themeName: name });
        const request = { type: "export_html", outputPath: join(root, "actual.html") };
        execFileSync(native, rpc,
            { cwd: root, input: JSON.stringify(request) + "\n" });
        assert.equal(css(page("actual.html")), css(page("expected.html")), name);
    }
    for (const name of ["dark", "light", "system", "missing"]) {
        writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: name }));
        await exportFromFile(session, { outputPath: join(root, "expected.html"), themeName: name === "missing" ? undefined : name });
        execFileSync(native, rpc,
            { cwd: root, input: JSON.stringify({ type: "export_html", outputPath: join(root, "actual.html") }) + "\n" });
        assert.equal(css(page("actual.html")), css(page("expected.html")), name);
    }
    console.log(`HTML export matches Pi: page bytes, ${checked} theme colors, and built-in and missing themes`);
} finally {
    rmSync(root, { recursive: true, force: true });
}
