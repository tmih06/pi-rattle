// Preloaded into Pi's Markdown and formula tests: notes the text of everything that they render.
import { registerHooks } from "node:module";

globalThis.recordMarkdown = (call) => process.getBuiltinModule("node:fs").appendFileSync(process.env.PI_MARKDOWN_RECORD, `${JSON.stringify(call)}\n`);

registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		if (url.endsWith("/src/components/markdown.ts")) {
			return { ...loaded, source: `${loaded.source}
{
	const render = Markdown.prototype.render;
	Markdown.prototype.render = function (width) {
		recordMarkdown({ text: this.text, width });
		return render.call(this, width);
	};
}` };
		}
		if (url.endsWith("/src/latex.ts")) {
			return { ...loaded, source: `${String(loaded.source).replace("export function renderLatex(", "function recordedLatex(")}
export function renderLatex(source, options = {}) {
	recordMarkdown({ formula: source, display: options.display === true });
	return recordedLatex(source, options);
}` };
		}
		return loaded;
	},
});
