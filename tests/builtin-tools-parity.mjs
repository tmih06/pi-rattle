// Runs Pi's own read, write, edit, ls, grep and find tools and the native ones on the same files, and compares their
// results, errors and the files they leave. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NativeSimulation } from "./simulation-client.mjs";

const piRoot = realpathSync(process.env.PI_ROOT ?? "../pi");
const binary = realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation");
const { createAllTools } = await import(pathToFileURL(join(piRoot, "packages/coding-agent/dist/core/tools/index.js")).href);
const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-rattle-builtin-")));

const lines = (count, text = (n) => `line ${n}`) => Array.from({ length: count }, (_, n) => text(n + 1)).join("\n");
const files = {
    "a.txt": "Alpha\nbeta\ngamma",
    "empty.txt": "",
    "newline.txt": "\n",
    "ends.txt": "one\ntwo\n",
    "crlf.txt": "one\r\ntwo\r\nthree\r\n",
    "mixed.txt": "one\r\ntwo\nthree\rfour\r\nfive",
    "mac.txt": "one\rtwo\rthree",
    "bom.txt": "\uFEFFfirst\nsecond\n",
    "quotes.txt": "say \u201Chello\u201D  \nit\u2019s \u2014 fine\u00A0now\t\nplain line\nend\n",
    "wide.txt": "\uFF21\uFF22 \uFB01le\nx\u0301y\nz\n",
    "repeat.txt": "a\nb\na\nb\na\n",
    "numbers.txt": lines(300),
    "many.txt": lines(2500),
    "many-ending.txt": `${lines(2000)}\n`,
    "fat.txt": lines(1500, (n) => `${n} ${"x".repeat(60)}`),
    "long.txt": `${"y".repeat(52 * 1024)}\nshort\n`,
    "later-long.txt": `short\n${"é".repeat(30 * 1024)}\nend`,
    "invalid.bin": Buffer.from([0x61, 0xff, 0x62, 0x0a, 0xc3, 0x28, 0xe2, 0x82]),
    "wide-line.txt": `${"é".repeat(499)}\u{1F600}tail needle\nneedle ${"n".repeat(600)}\n`,
    "src/one.ts": "import x\nneedle one\nafter\n",
    "src/two.ts": "needle two\nneedle again\nlast needle\n",
    "src/deep/three.ts": "nothing\nNeedle three\n",
    "src/deep/.hidden.ts": "needle hidden\n",
    "src/[odd] {name}/file.ts": "needle odd\n",
    "ignored/file.ts": "needle ignored\n",
    ".gitignore": "ignored/\n*.log\n",
    "skip.log": "needle log\n",
    "Upper.txt": "needle",
    "_under.txt": "", "-dash.txt": "", "10.txt": "", "9.txt": "", "b c.txt": "", "b-c.txt": "", "b_c.txt": "", "bc.txt": "",
    "\u00E9clair.txt": "e", "eclair.txt": "", "eclipse.txt": "", "z.txt": "", "\u00F1.txt": "", "~tilde.txt": "", "#hash.txt": "", "(paren).txt": "",
    "Screenshot 1.02.03\u202FPM.txt": "shot\n",
    "Capture d\u2019e\u0301cran.txt": "capture\n",
    "wide\u3000name.txt": "ideographic\n",
    "with%20percent.txt": "percent\n",
    "read-only.txt": "locked\n",
    "crlf-match.txt": "needle one\r\nneedle\rtwo\r\n",
    "many-matches.txt": lines(400, (n) => `match ${n}`),
    "separate-matches.txt": lines(60, (n) => (n % 7 === 0 ? `hit ${n}` : `row ${n}`)),
};
const samples = new URL("images/", import.meta.url);
/** Pictures of each format, one that is damaged, and one that is too large for a model. */
const pictures = Object.fromEntries(readdirSync(samples).map((name) => [name, readFileSync(new URL(name, samples))]));
pictures["damaged.png"] = pictures["palette.png"].subarray(0, 60);
pictures["large.bmp"] = Buffer.concat([pictures["plain.bmp"].subarray(0, 54), Buffer.alloc(2300 * 3 * 40, 77)]);
pictures["large.bmp"].writeUInt32LE(pictures["large.bmp"].length, 2);
pictures["large.bmp"].writeInt32LE(2300, 18);
pictures["large.bmp"].writeInt32LE(40, 22);
const latin = Buffer.from("needle caf\xe9\n", "latin1");

function restore() {
    for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const path = join(directory, name);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, content);
    }
    writeFileSync(join(directory, "latin.txt"), latin);
    mkdirSync(join(directory, "pictures"));
    for (const [name, content] of Object.entries(pictures)) writeFileSync(join(directory, "pictures", name), content);
    mkdirSync(join(directory, "vacant"));
    symlinkSync("nowhere", join(directory, "dangling"));
    symlinkSync("src", join(directory, "linked"));
    symlinkSync("loop", join(directory, "loop"));
    chmodSync(join(directory, "read-only.txt"), 0o444);
}

function snapshot(at = directory, prefix = "") {
    const found = {};
    for (const name of readdirSync(at).sort()) {
        const path = join(at, name);
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) found[prefix + name] = `-> ${readlinkSync(path)}`;
        else if (stat.isDirectory()) Object.assign(found, { [`${prefix}${name}/`]: "" }, snapshot(path, `${prefix}${name}/`));
        else found[prefix + name] = readFileSync(path).toString("base64");
    }
    return found;
}

const cases = [];
const add = (name, ...all) => { for (const args of all) cases.push([name, args]); };
const read = (path, offset, limit) => ({ path, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) });
for (const path of Object.keys(files)) add("read", read(path), read(path, 2), read(path, 1, 1), read(path, 2, 2));
for (const name of Object.keys(pictures)) add("read", read(`pictures/${name}`));
add("read", read("many.txt", 2499), read("many.txt", 2500), read("many.txt", 2501), read("many.txt", 100, 2100), read("many.txt", 0), read("many.txt", -5, 3),
    read("numbers.txt", 10, 0), read("numbers.txt", 290, 100), read("numbers.txt", 1.5), read("numbers.txt", 5, 2.5), read("numbers.txt", 5, -3), read("numbers.txt", 400),
    read("fat.txt", 1, 1000), read("fat.txt", 700, 800), read("fat.txt", 1000), read("later-long.txt", 2, 1), read("later-long.txt", 1, 1),
    read("ends.txt", 3), read("ends.txt", 4), read("missing.txt"), read("src"), read("a.txt/inner"), read("dangling"), read("loop"), read("x".repeat(300)),
    read("linked/one.ts"), read(`${directory}/a.txt`), read("./src/../a.txt"), read(pathToFileURL(join(directory, "a.txt")).href), read("file://host/a.txt"),
    read(`file://${directory}/missing%20file.txt`), read(`file://${directory}/Screenshot%201.02.03%20PM.txt`), read(`file://${directory}/with%2520percent.txt`),
    read("file:///a%2Fb"), read("Screenshot 1.02.03 PM.txt"), read("Capture d'\u00E9cran.txt"), read("wide name.txt"), read("a\u00A0b.txt"), read("missing's.txt"),
    read("latin.txt"), read("src/[odd] {name}/file.ts"), read("invalid.bin", 2));
add("write", { path: "new.txt", content: "new" }, { path: "x/y/z.txt", content: "deep\r\n" }, { path: "a.txt", content: "" }, { path: "a.txt/inner.txt", content: "x" },
    { path: "a.txt/deeper/inner.txt", content: "x" }, { path: "src", content: "x" }, { path: "dangling", content: "through" }, { path: "loop", content: "x" },
    { path: "Screenshot 1.02.03 PM.txt", content: "as written" }, { path: `file://${directory}/by%20url.txt`, content: "url" }, { path: "read-only.txt", content: "x" });
const edit = (path, ...pairs) => ({ path, edits: pairs.map(([oldText, newText]) => ({ oldText, newText })) });
add("edit", edit("a.txt", ["beta", "BETA"]), edit("a.txt", ["gamma", "delta\nepsilon\n"]), edit("a.txt", ["Alpha\n", ""]), edit("a.txt", ["missing", "x"]),
    edit("a.txt", ["missing", "x"], ["beta", "y"]), edit("a.txt", ["", "x"]), edit("a.txt", ["beta", "x"], ["", "x"]), edit("a.txt", ["beta", "beta"]),
    edit("a.txt", ["beta", "beta"], ["gamma", "gamma"]), edit("a.txt"), edit("a.txt", ["a\nga", "x"], ["beta", "y"]), edit("a.txt", ["gamma", "1"], ["Alpha", "2"]),
    edit("repeat.txt", ["a", "x"]), edit("repeat.txt", ["a\nb\na\nb", "x"]), edit("repeat.txt", ["b", "x"], ["a\nb\na\nb\na\n", "y"]),
    edit("crlf.txt", ["two\nthree", "2\n3\n4"]), edit("crlf.txt", ["two\r\n", "2\r\n"]), edit("mixed.txt", ["two\nthree", "2\n3"]), edit("mixed.txt", ["four\nfive", "4\n5"]),
    edit("mixed.txt", ["three\n", "3\n"]), edit("mixed.txt", ["\nfour", "\n\nfour"]), edit("mac.txt", ["two\n", "2\n2\n"]), edit("bom.txt", ["first", "1st"]), edit("bom.txt", ["\uFEFFfirst", "1st"]),
    edit("quotes.txt", ['say "hello"\nit\'s - fine now', "say bye"]), edit("quotes.txt", ['"hello"', "'hi'"], ["plain", "PLAIN"]), edit("quotes.txt", ["fine now", "ok"], ["end\n", ""]),
    edit("quotes.txt", ['"hello"  ', "x"]), edit("wide.txt", ["AB file", "ab"]), edit("wide.txt", ["\u00FD", "x"]), edit("empty.txt", ["x", "y"]), edit("newline.txt", ["\n", "\n\n"]), edit("newline.txt", ["\n", ""]),
    edit("numbers.txt", ["line 5\n", "five\n"], ["line 7\n", "seven\n"], ["line 200\n", ""], ["line 299", "x\ny"]), edit("numbers.txt", ["line 20\n", "a\nb\n"], ["line 90\n", "c\n"]),
    edit("numbers.txt", ["line 20\n", "a\n"], ["line 86\n", "c\n"]), edit("numbers.txt", ["line 20\n", "a\n"], ["line 87\n", "c\n"]), edit("numbers.txt", ["line 1", "x"]),
    edit("missing.txt", ["a", "b"]), edit("src", ["a", "b"]), edit("dangling", ["a", "b"]), edit("loop", ["a", "b"]), edit("loop's", ["a", "b"]), edit("a.txt/b", ["a", "b"]), edit("read-only.txt", ["locked", "open"]),
    edit("Screenshot 1.02.03 PM.txt", ["shot", "seen"]), edit("Capture d'\u00E9cran.txt", ["capture", "x"]), edit("invalid.bin", ["b", "c"]), edit("linked/one.ts", ["after", "before"]),
    { path: "a.txt", oldText: "beta", newText: "b" }, { path: "a.txt", edits: '[{"oldText":"beta","newText":"b"}]' }, { path: "a.txt", edits: '{"oldText":"beta","newText":"b"}' },
    { path: "a.txt", edits: { oldText: "beta", newText: "b" } }, { path: "a.txt", edits: "[]" }, { path: "a.txt", edits: [{ oldText: "beta", newText: "b" }], oldText: "gamma", newText: "c" });
add("ls", {}, { path: "" }, { path: "src" }, { path: "src/deep" }, { path: "vacant" }, { path: "missing" }, { path: "a.txt" }, { path: "dangling" }, { path: "loop" }, { path: "a.txt/b" }, { path: "linked" },
    { limit: 3 }, { limit: 0 }, { limit: 2.9 }, { limit: 1000 }, { path: ".." + directory.slice(directory.lastIndexOf("/")), limit: 5 }, { path: "missing's" });
add("grep", { pattern: "needle" }, { pattern: "needle", path: "src" }, { pattern: "needle", path: "src/one.ts" }, { pattern: "needle", path: "linked" }, { pattern: "needle", glob: "*.ts" },
    { pattern: "needle", glob: "./src/*.ts" }, { pattern: "needle", glob: "!*.ts" }, { pattern: "needle", glob: "!./src/**" }, { pattern: "needle", path: "src", glob: "deep/**" }, { pattern: "needle", ignoreCase: true, path: "src" },
    { pattern: "(needle", literal: true }, { pattern: "(needle" }, { pattern: "needle (one|two)" }, { pattern: "nothing at all" }, { pattern: "needle", path: "Upper.txt", limit: 1 }, { pattern: "needle", path: "src/two.ts", limit: 2 },
    { pattern: "needle", path: "src/two.ts", limit: 3 }, { pattern: "needle", path: "src/two.ts", limit: 1, context: 1 }, { pattern: "needle", path: "src/two.ts", limit: 1, context: 5 },
    { pattern: "hit", path: "separate-matches.txt", context: 2 }, { pattern: "hit", path: "separate-matches.txt", context: 3, limit: 2 }, { pattern: "hit", path: "separate-matches.txt", context: 8, limit: 2 },
    { pattern: "hit", path: "separate-matches.txt", context: -1, limit: 0 }, { pattern: "hit", path: "separate-matches.txt", context: 1.7, limit: 1.7 }, { pattern: "match", path: "many-matches.txt" }, { pattern: "match", path: "many-matches.txt", limit: 1000 },
    { pattern: "x", path: "fat.txt", limit: 5000 }, { pattern: "", path: "ends.txt" }, { pattern: "needle", path: "wide-line.txt" }, { pattern: "needle", path: "missing" }, { pattern: "needle", path: "dangling" }, { pattern: "needle", path: "loop" },
    { pattern: "needle", path: "a.txt/b" }, { pattern: "needle", path: "latin.txt" }, { pattern: "needle", path: "crlf-match.txt" }, { pattern: "-needle" }, { pattern: "needle", glob: "[" }, { pattern: "shot", path: "Screenshot 1.02.03 PM.txt" }, { pattern: "needle", path: "ignored" });
add("find", { pattern: "*.ts" }, { pattern: "*.txt" }, { pattern: "src/*.ts" }, { pattern: "./src/*.ts" }, { pattern: "**/*.ts" }, { pattern: "deep/*.ts" }, { pattern: "**/deep/*" }, { pattern: "deep/*.ts", path: "src" }, { pattern: "deep" }, { pattern: "upper.txt" },
    { pattern: "UPPER.txt" }, { pattern: "src/Deep" }, { pattern: "*.ts", path: "src/[odd] {name}" }, { pattern: "*/file.ts", path: "src" }, { pattern: `${directory}/src/*.ts` }, { pattern: "*", path: "vacant" }, { pattern: "*.ts", limit: 1 }, { pattern: "*.ts", limit: 0 },
    { pattern: "*.ts", limit: 4 }, { pattern: "*.ts", limit: 5 }, { pattern: "one.ts", limit: 1 }, { pattern: "[" }, { pattern: "*", path: "missing" }, { pattern: "*", path: "a.txt" }, { pattern: "*", path: "loop" }, { pattern: "*.ts", path: "linked" }, { pattern: "*.nothing" }, { pattern: "*.log" }, { pattern: "a.txt/" });

add("bash", { command: "printf hi" }, { command: "true" }, { command: "echo out; echo err >&2; exit 3" }, { command: "seq 3000" }, { command: "seq 3000; exit 2" }, { command: "seq 1 2000" }, { command: "seq 1 2001" },
    { command: `printf 'a\\377b\\303'` }, { command: `head -c 60000 /dev/zero | tr '\\0' x` }, { command: `head -c 60000 /dev/zero | tr '\\0' x; echo; echo; echo` }, { command: "for i in $(seq 900); do printf '%080d\\n' $i; done" },
    { command: "echo slow; sleep 5", timeout: 0.3 }, { command: "sleep 5", timeout: 0.2 }, { command: "echo x", timeout: 0 }, { command: "echo x", timeout: -1 }, { command: "echo x", timeout: 1e10 }, { command: "echo [$PI_SESSION_ID] [$PI_MODEL]" },
    { command: "pwd; cat < /dev/stdin" }, { command: "kill -9 $$" }, { command: "printf '\\357\\273\\277marked'" }, { command: "printf 'a\\r\\nb\\033[31mred'" }, { command: "if" }, { command: "missing-command" });

// Edits made at random from few distinct lines, so that matches repeat, touch and match only loosely.
let seed = Number(process.env.SEED ?? 7);
const random = (limit) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % limit; };
const pick = (list) => list[random(list.length)];
const pieces = ["a", "b", "c", "dd", "", "", "x  ", "\u201Cq\u201D", '"q"', "it\u2019s", "it's", "e\u0301", "\u00E9", "\u2014", "-", "\uFB01", "  indented", "\t"];
const breaks = [["\n"], ["\n"], ["\r\n"], ["\n", "\r\n"], ["\n", "\r\n", "\r"]];
for (let index = 0; index < Number(process.env.RANDOM_EDITS ?? 1500); index++) {
    const ending = pick(breaks);
    let content = random(8) === 0 ? "\uFEFF" : "";
    const count = 1 + random(random(4) === 0 ? 150 : 12);
    for (let line = 0; line < count; line++) content += pick(pieces) + (random(5) === 0 ? String(line) : "") + (line + 1 < count || random(2) ? pick(ending) : "");
    const plain = content.replace(/\r\n?/g, "\n");
    const pairs = Array.from({ length: 1 + random(3) }, () => {
        const start = random(plain.length + 1);
        let oldText = plain.slice(start, start + 1 + random(random(2) ? 6 : 40));
        if (random(3) === 0) oldText = oldText.replace(/[\u201C\u201D]/g, '"').replace(/\u2019/g, "'").replace(/\u2014/g, "-").replace(/ +\n/g, "\n");
        if (random(6) === 0) oldText = oldText.replace(/\n/g, "\r\n");
        const newText = random(4) === 0 ? "" : Array.from({ length: random(5) }, () => pick(pieces)).join(pick(["\n", "\n", "\r\n", ""]));
        return [oldText, newText];
    });
    cases.push(["edit", edit("random.txt", ...pairs), { "random.txt": content }]);
}

const strip = (value) => JSON.parse(JSON.stringify(value));
// The time and the name of the file with the whole output differ between runs.
const comparable = (value) => JSON.parse(JSON.stringify(value).replace(/"wall_time_seconds":[\d.]+/g, '"wall_time_seconds":0').replace(/pi-bash-[0-9a-f]+\.log/g, "pi-bash.log"));
const settle = async (promise) => { try { return { result: comparable(strip(await promise)) }; } catch (error) { return comparable({ error: error.message }); } };
const tools = createAllTools(directory);
process.env.PI_SESSION_ID = "outer";
process.env.PI_MODEL = "outer";
let native, same = 0;
const failures = [];
try {
    restore();
    native = new NativeSimulation(binary, directory);
    await native.hello();
    await native.request("init", {});
    let clean = JSON.stringify(snapshot());
    for (const [name, args, extra = {}] of cases) {
        const mutates = name === "write" || name === "edit";
        const prepare = () => { for (const [file, content] of Object.entries(extra)) writeFileSync(join(directory, file), content); };
        const outcome = async (run) => {
            prepare();
            const settled = await settle(run());
            if (!mutates) return settled;
            const small = Object.keys(extra).length > 0;
            const left = small ? readFileSync(join(directory, "random.txt"), "utf8") : JSON.stringify(snapshot());
            if (!small && left !== clean) restore();
            return { ...settled, left };
        };
        const expected = await outcome(async () => {
            const input = structuredClone(args);
            return tools[name].execute("call", tools[name].prepareArguments?.(input) ?? input);
        });
        const actual = await outcome(() => native.request("tool.run", { name, arguments: args }));
        if (actual.error !== undefined) actual.error = actual.error.replace(/^.*?tool execution failed: /s, "");
        // fd lists files from several threads.
        if (name === "find") for (const side of [expected, actual]) if (side.result && !args.limit) side.result.content[0].text = side.result.content[0].text.split("\n").sort().join("\n");
        if (name === "grep" && !args.limit) for (const side of [expected, actual]) if (side.result) side.result.content[0].text = side.result.content[0].text.split("\n").sort().join("\n");
        try {
            assert.deepEqual(actual, expected);
            same++;
        } catch {
            failures.push([name, args, extra, expected, actual]);
        }
        rmSync(join(directory, "random.txt"), { force: true });
    }
} finally {
    await native?.close?.();
    rmSync(directory, { recursive: true, force: true });
}
for (const [name, args, extra, expected, actual] of failures.slice(0, Number(process.env.SHOW ?? 5))) {
    const short = (value) => JSON.stringify(value)?.slice(0, 600);
    console.error(`${name} ${short(args)} ${short(extra)}\n  Pi:     ${short(expected)}\n  native: ${short(actual)}`);
}
console.log(`${same} of ${cases.length} tool calls match Pi`);
if (failures.length) process.exitCode = 1;
