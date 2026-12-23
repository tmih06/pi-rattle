// highlight.js as Pi has it, in the one file that `src/highlight.min.js` holds. Run with `--write` to update it.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../src/highlight.min.js", import.meta.url));

export async function bundle(piRoot) {
	const require = createRequire(join(piRoot, "package.json"));
	const { build } = require("esbuild");
	const { outputFiles } = await build({
		stdin: { contents: 'import hljs from "highlight.js/lib/index.js"; globalThis.hljs = hljs;', resolveDir: piRoot },
		bundle: true, minify: true, charset: "utf8", format: "iife", target: "es2020", write: false,
	});
	const license = readFileSync(join(dirname(require.resolve("highlight.js/package.json")), "LICENSE"), "utf8").trim();
	return `/*!\n${license}\n*/\n${outputFiles[0].text}`;
}

export const stored = () => readFileSync(file, "utf8");

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
	writeFileSync(file, await bundle(resolve(process.env.PI_ROOT ?? "../pi")));
}
