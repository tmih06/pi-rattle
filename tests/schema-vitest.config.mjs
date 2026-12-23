// Runs packages/schema's own tests with schema-recorder.ts between them and the code that they test.
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const source = join(process.env.PI_SCHEMA_ROOT, "src");
const recorder = fileURLToPath(new URL("schema-recorder.ts", import.meta.url));

export default {
    root: process.env.PI_SCHEMA_ROOT,
    test: { globals: true, environment: "node", reporters: ["dot"] },
    resolve: { conditions: ["source"], alias: { "pi-schema-original": source } },
    ssr: { resolve: { conditions: ["source"] } },
    server: { fs: { strict: false } },
    plugins: [{
        name: "record-schema-calls",
        enforce: "pre",
        resolveId(name, importer) {
            // shared.test.ts looks at the JavaScript functions themselves.
            if (importer?.endsWith("/shared.test.ts")) return;
            if (importer?.includes("/packages/schema/test/") && /\/src\/(index|coerce)\.ts$/.test(name)) return recorder;
        },
    }],
};
