// The regular expressions of Pi's Markdown parser, as `src/markdown_rules.json` keeps them.
// `node tests/markdown-rules.mjs --write` updates the file; the parity test checks that it is current.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const file = fileURLToPath(new URL("../src/markdown_rules.json", import.meta.url));

export async function rules(piRoot) {
	const require = createRequire(join(piRoot, "packages/tui/package.json"));
	const load = (name) => import(pathToFileURL(require.resolve(name)).href);
	const { Lexer } = await load("marked");
	// marked-cjk-friendly keeps its rules to itself, so they are taken as it makes them.
	const made = [];
	const Original = globalThis.RegExp;
	globalThis.RegExp = class extends Original {
		constructor(source, flags) {
			super(source, flags);
			made.push(this);
		}
	};
	try {
		await load("marked-cjk-friendly");
	} finally {
		globalThis.RegExp = Original;
	}
	const { cjkPunctuationRegex } = await import(pathToFileURL(join(piRoot, "packages/tui/dist/utils.js")).href);
	const { gfm: block } = Lexer.rules.block;
	const { gfm: inline } = Lexer.rules.inline;
	const [cjk, cjkOrPunctuation, , asteriskEnd, underscoreEnd] = made;
	const chosen = {
		newline: block.newline, block_code: block.code, fences: block.fences, heading: block.heading, hr: block.hr,
		blockquote: block.blockquote, list: block.list, html: block.html, definition: block.def, table: block.table,
		setext: block.lheading, paragraph: block.paragraph, block_text: block.text,
		escape: inline.escape, tag: inline.tag, link: inline.link, reference: inline.reflink, short_reference: inline.nolink,
		reference_search: inline.reflinkSearch, emphasis_start: inline.emStrongLDelim, punctuation: inline.punctuation,
		code_span: inline.code, line_break: inline.br, autolink: inline.autolink, url: inline.url, url_end: inline._backpedal,
		text: inline.text, escaped: inline.anyPunctuation, skip: inline.blockSkip,
		cjk, cjk_or_punctuation: cjkOrPunctuation, asterisk_end: asteriskEnd, underscore_end: underscoreEnd,
		cjk_punctuation: cjkPunctuationRegex,
	};
	return Object.fromEntries(Object.entries(chosen).map(([name, { source, flags }]) => [name, [source, flags]]));
}

export const stored = () => JSON.parse(readFileSync(file, "utf8"));

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
	const found = await rules(resolve(process.env.PI_ROOT ?? "../pi"));
	writeFileSync(file, `${JSON.stringify(found, undefined, 1)}\n`);
}
