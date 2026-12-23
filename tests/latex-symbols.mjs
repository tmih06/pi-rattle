// The tables of Pi's formula renderer, which `src/latex_symbols.json` holds. Run with `--write` to update them.
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../src/latex_symbols.json", import.meta.url));
const names = {
	symbols: "SYMBOLS", negated: "NEGATED_SYMBOLS", blackboard: "BLACKBOARD", superscripts: "SUPERSCRIPTS",
	subscripts: "SUBSCRIPTS", accents: "ACCENTS", named_operators: "NAMED_OPERATORS", limit_operators: "LIMIT_OPERATORS",
	display_limits: "DISPLAY_LIMIT_SYMBOLS", relations: "RELATION_COMMANDS", spaces: "SPACING_COMMANDS",
	negative_spaces: "NEGATIVE_SPACING_COMMANDS", font_switches: "FONT_SWITCH_COMMANDS", ignored: "IGNORED_COMMANDS",
	sizes: "SIZE_COMMANDS", wrappers: "PLAIN_WRAPPERS",
};

export function symbols(piRoot) {
	const source = stripTypeScriptTypes(readFileSync(join(piRoot, "packages/tui/src/latex.ts"), "utf8"))
		.replace(/^import .*$/gm, "").replace(/^export /gm, "");
	const tables = new Function(`${source}\nreturn {${Object.entries(names).map(([name, constant]) => `${name}: ${constant}`)}};`)();
	return Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, table instanceof Set ? [...table] : table]));
}

export const stored = () => JSON.parse(readFileSync(file, "utf8"));

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
	const tables = Object.entries(symbols(process.env.PI_ROOT ?? "../pi"));
	writeFileSync(file, `{\n${tables.map(([name, table]) => `\t${JSON.stringify(name)}: ${JSON.stringify(table)}`).join(",\n")}\n}\n`);
}
