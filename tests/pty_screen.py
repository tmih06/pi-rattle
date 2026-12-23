"""What a terminal shows after the given output, with its styles."""

import subprocess


def rendered_screen(transcript, pi_root, rows=28):
    return subprocess.check_output(
        ["node", "-e", """
const { Terminal } = require(require.resolve("@xterm/headless", {paths: [process.argv[1]]}));
const terminal = new Terminal({cols: 100, rows: Number(process.argv[2]), allowProposedApi: true});
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => terminal.write(Buffer.concat(chunks), () => {
    const buffer = terminal.buffer.active;
    const cell = buffer.getNullCell();
    const rows = [];
    for (let row = 0; row < terminal.rows; row++) {
        const line = buffer.getLine(buffer.viewportY + row);
        const styles = [];
        let previous = "";
        for (let col = 0; col < terminal.cols; col++) {
            const c = line?.getCell(col, cell);
            const color = (mode, value) => mode === 0 ? "default" : `${mode}:${value.toString(16)}`;
            const style = c && [
                c.isFgDefault() ? "default" : color(c.isFgRGB() ? 2 : 1, c.getFgColor()),
                c.isBgDefault() ? "default" : color(c.isBgRGB() ? 2 : 1, c.getBgColor()),
                c.isBold() ? "bold" : "",
                c.isDim() ? "dim" : "",
                c.isItalic() ? "italic" : "",
                c.isUnderline() ? `underline=${c.getUnderlineStyle()}` : "",
                c.isUnderline() ? `underline-color=${color(c.getUnderlineColorMode(), c.getUnderlineColor())}` : "",
                c.isBlink() ? "blink" : "",
                c.isInverse() ? "inverse" : "",
                c.isInvisible() ? "invisible" : "",
                c.isStrikethrough() ? "strikethrough" : "",
                c.isOverline() ? "overline" : "",
            ].filter(Boolean).join(" ");
            if (style !== previous) {
                if (col !== 0 || style !== "default default") styles.push(`${col + 1}:${style}`);
                previous = style;
            }
        }
        const text = line?.translateToString(true) ?? "";
        rows.push(styles.length ? `${JSON.stringify(text)} [${styles.join("; ")}]` : text);
    }
    console.log(rows.join("\\n"));
    terminal.dispose();
}));
""", str(pi_root / "packages/tui"), str(rows)], input=transcript, text=False,
    ).decode().splitlines(keepends=True)
