// Compares themes with Pi's own: the system theme for many terminals, the built-in ones, and theme files that are right or
// wrong in different ways. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

delete process.env.COLORFGBG;
const root = realpathSync(process.env.PI_ROOT ?? "../pi");
const load = (path) => import(pathToFileURL(join(root, "packages", path)).href);
const themes = await load("coding-agent/dist/modes/interactive/theme/theme.js");
const { generateSystemThemeColors } = await load("coding-agent/dist/modes/interactive/theme/system-theme.js");
const { validateThemeJson } = await load("coding-agent/dist/modes/interactive/theme/theme-schema.js");
const { THEME_TOKENS } = await load("coding-agent/dist/modes/interactive/theme/theme-tokens.js");
const { colorToHex } = await load("tui/dist/index.js");
themes.setThemeJsonValidator(validateThemeJson);

const directory = mkdtempSync(join(tmpdir(), "pi-rattle-theme-"));
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), directory, process.env);
const tokens = Object.keys(THEME_TOKENS);
const panel = (token) => THEME_TOKENS[token].slot === "background";

let seed = Number(process.env.SEED ?? 1);
const random = (limit) => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
};
const pick = (values) => values[random(values.length)];

let checks = 0;
const differences = [];
function same(name, actual, expected) {
    checks++;
    if (isDeepStrictEqual(actual, expected)) return;
    differences.push(name);
    if (differences.length > 8) return;
    if (actual.starts && expected.starts) {
        const wrong = tokens.filter((token) => actual.starts[token] !== expected.starts[token] || actual.colors[token] !== expected.colors[token]);
        console.error(name, actual.appearance, expected.appearance, wrong.length, wrong.slice(0, 4)
            .map((token) => [token, actual.starts[token], expected.starts[token], actual.colors[token], expected.colors[token]]));
    } else console.error(name, actual, expected);
}

const summary = (theme) => ({
    starts: Object.fromEntries(tokens.map((token) => [token, panel(token) ? theme.getBgAnsi(token) : theme.getFgAnsi(token)])),
    colors: Object.fromEntries(tokens.map((token) => [token, colorToHex(theme.colors[token])])),
    appearance: theme.appearance,
});

const rgb = (color) => color && { r: color[0], g: color[1], b: color[2] };
const color = () => [random(256), random(256), random(256)];
const near = (level, spread) => [0, 1, 2].map(() => Math.max(0, Math.min(255, level + random(spread * 2 + 1) - spread)));

async function terminal(name, { foreground, background, palette, gray = false, scheme, trueColor = true }) {
    const colors = { foreground: rgb(foreground), background: rgb(background), palette: palette?.map(rgb) };
    themes.setTerminalColorScheme(scheme);
    themes.setTerminalColors(colors);
    const made = generateSystemThemeColors({ ...colors, saturation: gray ? 0 : 1, appearanceHint: themes.getTerminalTheme() });
    const part = (wanted) => Object.fromEntries(Object.entries(made.colors).filter(([token]) => panel(token) === wanted));
    const theme = new themes.Theme(part(false), part(true), trueColor ? "truecolor" : "256color", { name: "system", appearance: made.appearance, dim: made.dim });
    const expected = summary(theme);
    same(name, await native.request("theme.describe", { foreground, background, palette, gray, scheme, trueColor }), expected);
}

async function file(name, content, trueColor = true) {
    const path = join(directory, "tested");
    writeFileSync(path, content);
    let expected;
    try {
        expected = summary(themes.loadThemeFromPath(path, trueColor ? "truecolor" : "256color"));
    } catch (error) {
        expected = { error: error.message.replaceAll(path, "tested") };
    }
    same(name, await native.request("theme.describe", { content, trueColor }), expected);
}

try {
    await native.hello();
    await native.request("init", {});
    for (const scheme of [undefined, "light", "dark"]) for (const gray of [false, true]) await terminal(`silent ${scheme} ${gray}`, { scheme, gray });
    const usual = [[0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0], [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229], [127, 127, 127], [255, 0, 0],
        [0, 255, 0], [255, 255, 0], [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255]];
    // Every gray, since the rules change with the lightness of the background.
    for (let level = 0; level < 256; level += 3) {
        await terminal(`gray ${level}`, { background: [level, level, level], foreground: level < 128 ? [229, 229, 229] : [20, 20, 20], palette: usual });
        await terminal(`gray ${level} alone`, { background: [level, level, level], trueColor: false });
    }
    for (let index = 0; index < 400; index++) {
        const dark = random(2) === 0;
        const background = pick([color, () => near(dark ? 25 : 235, 20)])();
        const foreground = pick([color, () => near(dark ? 220 : 40, 30), () => undefined])();
        const palette = pick([() => usual, () => usual.map(color), () => undefined])();
        await terminal(`terminal ${index}`, { background, foreground, palette, gray: random(6) === 0, trueColor: random(4) > 0 });
    }

    const built = (name) => readFileSync(join(root, `packages/coding-agent/src/modes/interactive/theme/${name}.json`), "utf8");
    themes.setTerminalColorScheme(undefined);
    themes.setTerminalColors({});
    for (const name of ["dark", "light"]) for (const trueColor of [true, false]) await file(name, built(name), trueColor);
    const dark = JSON.parse(built("dark"));
    const changed = (change) => {
        const theme = structuredClone(dark);
        change(theme);
        return JSON.stringify(theme);
    };
    const values = ["", 0, 7, 16, 100, 255, "#abc", "#a1B2c3", "oklch(0.7 0.1 200)", "oklch(70% 0.1 200)", "okhsl(120 50% 50%)", "OKHSL(120 1 0.5)", "cyan", "a", "b"];
    for (let index = 0; index < 150; index++) {
        await file(`colors ${index}`, changed((theme) => {
            theme.vars = { ...theme.vars, a: pick(values.slice(0, 13)), b: "a" };
            for (const token of tokens) if (random(2)) theme.colors[token] = pick(values);
            if (random(3) === 0) theme.appearance = pick(["light", "dark"]);
            else delete theme.appearance;
            for (const [token, { fallback }] of Object.entries(THEME_TOKENS)) if (fallback && random(2)) delete theme.colors[token];
        }), random(3) > 0);
    }
    const wrong = {
        "no colors": (theme) => delete theme.colors, "no name": (theme) => delete theme.name, "slash": (theme) => (theme.name = "a/b"),
        "empty name": (theme) => (theme.name = ""), "name of a number": (theme) => (theme.name = 3), "one missing": (theme) => delete theme.colors.accent,
        "two missing": (theme) => { delete theme.colors.text; delete theme.colors.error; }, "unknown color": (theme) => (theme.colors.other = "#fff"),
        "unknown field": (theme) => (theme.other = 1), "missing and unknown": (theme) => { delete theme.colors.accent; theme.other = 1; },
        "number too high": (theme) => (theme.colors.accent = 256), "negative": (theme) => (theme.colors.accent = -1), "fraction": (theme) => (theme.colors.accent = 1.5),
        "null color": (theme) => (theme.colors.accent = null), "bad appearance": (theme) => (theme.appearance = "gray"), "bad variable": (theme) => (theme.vars.x = true),
        "unknown variable": (theme) => (theme.colors.accent = "nowhere"), "circle": (theme) => { theme.vars.x = "y"; theme.vars.y = "x"; theme.colors.accent = "x"; },
        "bad hex": (theme) => (theme.colors.accent = "#12"), "bad oklch": (theme) => (theme.colors.accent = "oklch(1)"), "colors in a list": (theme) => (theme.colors = []),
        "bad export": (theme) => (theme.export = { pageBg: null, other: 1 }), "bad schema": (theme) => (theme.$schema = 1),
        "all wrong": (theme) => { theme.other = 1; delete theme.name; theme.vars.x = null; theme.appearance = 3; delete theme.colors.text; theme.colors.dim = null; },
        "no name and unknown": (theme) => { delete theme.name; theme.other = 1; theme.another = 2; }, "variables in a list": (theme) => (theme.vars = []),
        "missing and bad colors": (theme) => { delete theme.colors.text; theme.colors.accent = null; theme.colors.other = 1; },
        "export of a number": (theme) => (theme.export = 2), "no tokens": (theme) => (theme.colors = {}),
        "two bad colors": (theme) => { theme.colors.text = "#zzz"; theme.colors.accent = "gone"; }, "unused bad variable": (theme) => (theme.vars.x = "gone"),
    };
    for (const [name, change] of Object.entries(wrong)) await file(name, changed(change));
    for (const content of ["", "{", "[]", "null", "3", "\"x\"", "{\"name\":\"x\"}", "{\"name\":\"x\",}", "\ufeff" + JSON.stringify(dark), "{\"a\":1} x", "nope"]) {
        await file(`content ${content.slice(0, 20)}`, content);
    }
} finally {
    await native.close();
    rmSync(directory, { recursive: true, force: true });
}
assert.equal(differences.length, 0, `${differences.length} of ${checks} themes differ: ${differences.slice(0, 40).join(", ")}`);
console.log(`theme parity ok: ${checks} themes`);
