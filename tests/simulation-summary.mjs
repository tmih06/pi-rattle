import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { nativeEvidence } from "./simulation-native-evidence.mjs";

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const all = report.testResults.flatMap((file) => file.assertionResults);
const passed = all.filter((test) => test.status === "passed").length;
const failed = all.filter((test) => test.status === "failed").length;
const skipped = all.filter((test) => test.status === "pending" || test.status === "skipped").length;
if (report.testResults.length !== 119 || all.length !== 569 || skipped !== 1 ||
    passed + failed + skipped !== 569 || Number(process.argv[3]) !== (failed ? 1 : 0)) {
    console.error(`Incomplete simulation run: ${report.testResults.length} files, ${all.length} cases, ${skipped} skipped (runner exit ${process.argv[3]})`);
    process.exitCode = 2;
} else {
    const uncredited = report.testResults.flatMap(({ name, assertionResults }) => assertionResults
        .filter((test) => test.status === "passed" && !nativeEvidence(basename(name), test.title))
        .map(({ fullName }) => ({ file: basename(name), case: fullName })));
    writeFileSync(join(dirname(process.argv[2]), "simulation-uncredited.json"), JSON.stringify(uncredited, null, 2) + "\n");
    console.log(`Native simulations: ${passed - uncredited.length}/569 credited, ${uncredited.length} uncredited Vitest passes, ${failed} failed, ${skipped} upstream skip (119 files)`);
    process.exitCode = failed || uncredited.length ? 1 : 0;
}
