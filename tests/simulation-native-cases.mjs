// Puts the native versions of `simulation-native-cases.ts` in place of the bodies of the cases that are named here.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nativeCases } from "./simulation-native-evidence.mjs";

const suite = process.argv[2];
for (const [file, titles] of nativeCases) {
    const path = join(suite, file);
    const lines = readFileSync(path, "utf8").split("\n");
    for (const title of titles) {
        const start = lines.findIndex((line) => line.includes(`(${JSON.stringify(title)}, `) && /\b(it|test)(\.each\(.*\))?\(|^\s*\]\)\(/.test(line));
        const quoted = JSON.stringify(title);
        // A title on a line of its own has its body on the lines after it.
        const own = lines.findIndex((line) => line.trim() === `${quoted},`);
        if (start < 0 && own >= 0) {
            const indent = /^\s*/.exec(lines[own])[0];
            const last = lines.findIndex((line, index) => index > own && line === `${indent}},`);
            lines.splice(own, last - own + 1, `${indent}${quoted}, native[${quoted}],`);
            continue;
        }
        if (start < 0) throw new Error(`${file} has no case ${title}`);
        const indent = /^\s*/.exec(lines[start])[0];
        const end = lines.findIndex((line, index) => index >= start && line === `${indent}});`);
        const head = lines[start].slice(0, lines[start].indexOf(`(${quoted}`));
        lines.splice(start, end - start + 1, `${head}(${quoted}, native[${quoted}]);`);
    }
    const module = file.includes("/") ? "../simulation-native-cases.ts" : "./simulation-native-cases.ts";
    writeFileSync(path, `import { native } from "${module}";\n${lines.join("\n")}`);
}
