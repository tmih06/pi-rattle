// Compares the native Markdown, formulas and source code with Pi's: first everything that Pi's own tests render, then
// random text. Two rows are the same if the terminal would show the same. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundle, stored as storedBundle } from "./highlight-bundle.mjs";
import { stored as storedSymbols, symbols } from "./latex-symbols.mjs";
import { rules, stored as storedRules } from "./markdown-rules.mjs";
import { NativeSimulation } from "./simulation-client.mjs";

process.env.FORCE_COLOR = "3";
const piRoot = realpathSync(process.env.PI_ROOT ?? "../pi");
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const load = (path) => import(pathToFileURL(join(piRoot, path)).href);
const directory = mkdtempSync(join(tmpdir(), "pi-rattle-markdown-"));
const native = new NativeSimulation(binary, directory, process.env);
const show = Number(process.env.SHOW ?? 5);
const rounds = Number(process.env.ROUNDS ?? 6000);
let checks = 0;
let differences = 0;

/** What a terminal shows for a row: each character with its colors, its decorations and its link. */
function cells(row) {
	const shown = [];
	const style = { color: 39, on: new Set(), link: "" };
	const ends = { 22: [1, 2], 23: [3], 24: [4], 25: [5], 27: [7], 28: [8], 29: [9] };
	for (const [part, codes, link] of row.matchAll(/\x1b\[([\d;]*)m|\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)|[^\x1b]|\x1b/gu)) {
		if (link !== undefined) style.link = link;
		else if (codes === undefined) {
			const on = [...style.on].filter((code) => part !== " " || code === 4 || code === 9).sort().join();
			const plain = part === " " && !style.on.has(4) && !style.on.has(9);
			shown.push([part, plain ? "" : style.color, on, style.link].join("|"));
		} else {
			const list = codes.split(";").map(Number);
			for (let at = 0; at < list.length; at++) {
				const code = list[at];
				if (code === 0) Object.assign(style, { color: 39, on: new Set() });
				else if (code === 38 && list[at + 1] === 5) { style.color = 30 + list[at + 2]; at += 2; }
				else if (code >= 30 && code <= 39) style.color = code;
				else if (ends[code]) for (const ended of ends[code]) style.on.delete(ended);
				else style.on.add(code);
			}
		}
	}
	return shown.join("\n");
}

async function same(params, expected) {
	const actual = await native.request("markdown.render", params);
	checks++;
	const matches = Array.isArray(expected) && Array.isArray(actual)
		? expected.length === actual.length && expected.every((row, index) => row === actual[index] || cells(row) === cells(actual[index]))
		: expected === actual;
	if (matches) return;
	if (++differences > show) return;
	const at = Array.isArray(expected) && Array.isArray(actual) ? expected.findIndex((row, index) => cells(row) !== cells(actual[index] ?? "")) : 0;
	const part = (rows) => Array.isArray(rows) ? { rows: rows.length, from: at, first: rows.slice(at, at + 3) } : rows;
	console.error(JSON.stringify(params), "\n  Pi:    ", JSON.stringify(part(expected)), "\n  native:", JSON.stringify(part(actual)));
}

const widths = process.env.WIDTHS?.split(",").map(Number) ?? [1, 2, 3, 5, 10, 20, 40, 80, 120];
let seed = Number(process.env.SEED ?? 1);
function random(count) {
	seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
	return Math.floor((seed / 2 ** 32) * count);
}
const pick = (list) => list[random(list.length)];

const words = ["word", "two words", "a", "漢字", "日本語。", "한국어", "é", "👨‍👩‍👧", "1", "x_y_z", "snake_case", "(paren)", "“quoted”",
	"https://example.com/a_b?c=d.", "www.example.org", "me@example.com", "http://例え.jp/、", "a|b", "\\|", "&amp;", "50% + 3 = 4", "$5 and $6",
	"averyveryveryverylongwordthatdoesnotfitanywhere"];
const pieces = ["*", "**", "***", "_", "__", "~~", "~", "`", "``", "```", "[", "]", "](", ")", "![", "<", ">", "<b>", "</b>", "<a href=\"x\">", "</a>",
	"<!-- c -->", "<!--", "-->", "\\", "\\*", "\\\\", " ", "  ", "\n", "  \n", "\\\n", "\n\n", "$", "$$", "\\(", "\\)", "\\[", "\\]",
	"[ref]", "[text][ref]", "[text](https://example.com)", "[text](<a b>)", "[a](b \"c\")", "[mail](mailto:me@example.com)", "|", "$x^2$", "\\(\\frac{a}{b}\\)"];
const starts = ["# ", "## ", "### ", "- ", "* ", "+ ", "1. ", "2) ", "10. ", "- [ ] ", "- [x] ", "> ", ">", "> > ", "> - ", "- > ", "    ", "  ", "   ", "      ",
	"\t", "```", "```js\n", "~~~", "---", "***", "===", "| a | b |\n| - | :-: |\n| ", "|", "a | b\n--- | ---\n", "<div>", "<!-- c -->", "[ref]: https://example.com",
	"[other]: <u>", "$$\n", "\\[", "", "", "", "", "-", "1.", "# x #", "\n"];

function line() {
	let text = pick(starts);
	for (let count = random(6); count > 0; count--) text += random(2) ? pick(words) : pick(pieces);
	if (random(3) === 0) text += ` ${pick(words)}`;
	return text;
}

const formulas = ["x", "y", "ab", "12", ".", ",", "+", "-", "=", "<", "(", ")", "[", "]", "|", "&", "~", " ", "  ", "^", "_", "^2", "_i", "^{n+1}", "_{ij}", "{", "}", "{a}",
	"\\\\", "\\,", "\\!", "\\frac{a}{b}", "\\frac", "\\tfrac12", "\\sqrt{x}", "\\sqrt[3]{x+1}", "\\sum", "\\sum_{i=0}^{n}", "\\int_0^1", "\\lim_{x \\to 0}", "\\limits", "\\nolimits",
	"\\alpha", "\\cdot", "\\leq", "\\sin", "\\log", "\\mathbb{R}", "\\mathbf{v}", "\\text{if }", "\\left(", "\\right)", "\\left.", "\\hat{x}", "\\vec{ab}", "\\not=", "\\not\\in",
	"\\operatorname{rank}", "\\operatorname*{argmax}_x", "\\pmod{n}", "\\overset{a}{b}", "\\underset{x}{y}", "\\binom{n}{k}", "\\boxed{z}", "\\unknown", "\\quad", "é", "漢",
	"\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}", "\\begin{cases} x, & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}", "\\begin{matrix} 1 \\\\[2pt] 22 \\end{matrix}",
	"\\begin{aligned} a &= b \\\\ &= \\frac{c}{d} \\end{aligned}", "\\begin{bmatrix} \\frac{a}{b} & 1 \\end{bmatrix}", "\\begin{array}{cc} a & b \\\\ c & d \\\\ e \\end{array}"];

const samples = ["# C#\n## F# ##\n### hash###", "#\n## ###\n###\nAfter", "Primary\n===\n\nSecondary\nheading\n-\n\n---\n\nAfter", `${">".repeat(60)}x`,
	"```text title=example\ncontents\n```", "````a ``` b```` `a `` b` ``a ` b`` `a```", "~~escaped \\~~ sign~~ and ~~~word~~~ and ~one~", "[notes](_trash/notes.md)",
	"> q\n>\n> <!-- c -->\n>\n> r\n\n- a\n\n  <!-- c -->\n\n  b\n- <!-- c --> item", "- [x] a\n- [ ] # b\n- [ ] [c][d]\n\n[d]: e", "| a |\n|:-:|\n| b \\| c | d |\n\nAfter",
	"> - https://example.com/a[text](<a b>)\nq", "1986\\. A year\n\n7) seven\n8) eight\n1. one", "$$\n\\sum_{i=0}^n \\frac{x_i}{2}\n$$\nAfter"];

const codes = {
	typescript: "// note\nexport const a: Map<string, number> = new Map([[`x${1 + 2}y`, 0x1f]]);\nclass A<T> extends B { @dec() get b() { return /re+/g.test('a') && null; } }",
	python: "@decorator\ndef f(a, *b: int) -> str:\n    \"\"\"Doc\n    more\"\"\"\n    return f\"{a!r} & <b>\" if None else 1.5e3  # done",
	rust: "#[derive(Debug)]\npub fn main<'a>(x: &'a str) -> Option<u8> { println!(\"{}\", x); let r = r#\"raw\"#; None }",
	bash: "for f in *.txt; do\n  echo \"$f ${x:-y}\" | grep -v '^#' && exit 1 # c\ndone",
	json: "{\"a\": [1, true, null], \"b\\n\": \"<&>'\"}",
	html: "<!DOCTYPE html>\n<div class=\"a\" id=b><script>let a = 1 < 2;</script><style>a { color: red }</style>&amp;</div>",
	css: "@media print { a:hover, #b .c[d=\"e\"] { margin: 1px 2em !important; } }", diff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new",
	markdown: "# Head\n\n*em* **strong** `code` [a](b)\n\n> quote\n- item", sql: "SELECT a, COUNT(*) FROM t WHERE b = 'c' -- d", go: "func (a *A) B() error { return nil }",
	yaml: "a: &b\n  - 'c' # d\n  - 12", cpp: "#include <a>\ntemplate <typename T> int f() { return 1'000; }", tsx: "const a = <B c={1}>d</B>;", nothing: "plain <text>\n\nmore",
	haskell: "f :: Int -> Int\nf x = x + 1 -- c", dockerfile: "FROM a:b\nRUN echo 'x'", toml: "[a]\nb = \"c\" # d", ini: "[a]\nb = 1", "c++": "int a;", TypeScript: "let a = 1;",
};

try {
	// The rules can only be read while their module loads for the first time.
	assert.deepEqual(storedRules(), await rules(piRoot), "markdown_rules.json is out of date");
	const [{ initTheme, getMarkdownTheme, highlightCode, theme }, { Markdown, renderLatex, setCapabilities }] = await Promise.all([
		load("packages/coding-agent/dist/modes/interactive/theme/theme.js"), load("packages/tui/dist/index.js")]);
	const { loadAllHighlightLanguages } = await load("packages/coding-agent/dist/utils/syntax-highlight.js");
	await loadAllHighlightLanguages();
	initTheme();
	assert.deepEqual(storedSymbols(), symbols(piRoot), "latex_symbols.json is out of date");
	assert.equal(storedBundle(), await bundle(piRoot), "highlight.min.js is out of date");
	await native.hello();
	await native.request("init", {});

	const markdown = async (text, width) => {
		const params = { text, width, paddingX: random(3), paddingY: random(4) === 0 ? 1 : 0, hyperlinks: random(2) === 0,
			showLinkUrls: random(4) === 0, asWritten: random(4) === 0, style: pick(["", "", "muted", "thinking"]) };
		setCapabilities({ images: null, trueColor: true, hyperlinks: params.hyperlinks });
		const style = params.style === "" ? undefined : { color: (text) => theme.fg("thinkingText", text), italic: params.style === "thinking" };
		const options = params.asWritten ? { preserveOrderedListMarkers: true, preserveBackslashEscapes: true } : {};
		const component = new Markdown(text, params.paddingX, params.paddingY, { ...getMarkdownTheme(), showLinkUrls: params.showLinkUrls }, style, options);
		// Text that shows nothing is one empty row the first time and no row from then on.
		component.render(width);
		await same(params, [...component.render(width)]);
	};
	const formula = (text, display) => same({ text, display }, renderLatex(text, { display }) ?? null);

	const recording = join(directory, "calls.jsonl");
	const run = spawnSync(process.execPath, ["--import", fileURLToPath(new URL("markdown-recorder.mjs", import.meta.url)), "--test",
		"test/markdown.test.ts", "test/latex.test.ts"], { cwd: join(piRoot, "packages/tui"), encoding: "utf8",
		env: { ...process.env, FORCE_COLOR: "0", PI_MARKDOWN_RECORD: recording } });
	assert.equal(run.status, 0, `Pi's Markdown tests fail while they are recorded: ${run.stdout.slice(-3000)}`);
	const calls = [...new Set(readFileSync(recording, "utf8").trimEnd().split("\n"))].map((call) => JSON.parse(call));
	for (const call of calls) {
		if (call.formula !== undefined) await formula(call.formula, call.display);
		// The native component leaves out control characters, which Pi's lets through.
		else if (call.text.length < 20000 && !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(call.text)) await markdown(call.text, call.width);
	}
	const recorded = checks;
	for (const text of samples) for (const width of [20, 60, 80]) await markdown(text, width);
	console.log(`Markdown and formulas of Pi's tests: ${recorded - differences} of ${recorded} the same`);
	assert.ok(recorded > 200, "Pi's tests rendered nothing");

	for (const [language, code] of Object.entries(codes)) await same({ language, text: code }, highlightCode(code, language));
	for (let round = 0; round < rounds; round++) {
		const lines = Array.from({ length: 1 + random(8) }, line);
		await markdown(lines.join("\n"), pick(widths));
		await formula(Array.from({ length: 1 + random(7) }, () => pick(formulas)).join(random(2) ? " " : ""), random(2) === 0);
	}
	console.log(`Random Markdown and formulas, and code in ${Object.keys(codes).length} languages: ${checks - recorded} checks`);
	assert.equal(differences, 0, `${differences} of ${checks} differ`);
} finally {
	await native.close();
	rmSync(directory, { recursive: true, force: true });
}
