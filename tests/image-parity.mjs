// Compares how images are prepared for models with Pi's own way: each format, turned photos, random sizes and limits, and
// damaged files. PI_ROOT names a built checkout of Pi.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { NativeSimulation } from "./simulation-client.mjs";

const agent = join(realpathSync(process.env.PI_ROOT ?? "../pi"), "packages/coding-agent");
const { processImage } = await import(pathToFileURL(join(agent, "dist/utils/image-process.js")).href);
const { PhotonImage } = createRequire(join(agent, "package.json"))("@silvia-odwyer/photon-node");
const directory = mkdtempSync(join(tmpdir(), "pi-rattle-image-"));
const native = new NativeSimulation(realpathSync(process.env.PI_SIMULATION_BINARY ?? "build/pi-simulation"), directory, process.env);

let seed = Number(process.env.SEED ?? 1);
const random = (limit) => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
};

let checks = 0;
const differences = [];
async function same(name, bytes, mimeType, autoResizeImages = true, resizeOptions = undefined) {
    const expected = await processImage(bytes, mimeType, { autoResizeImages, resizeOptions });
    const result = await native.request("image.prepare", { data: Buffer.from(bytes).toString("base64"), mimeType, resize: autoResizeImages,
        ...(resizeOptions ? { inputLimits: { images: { resize: resizeOptions } } } : {}) });
    checks++;
    if (isDeepStrictEqual(result, expected)) return;
    const brief = (value) => ({ ...value, ...(value.data ? { data: `${value.data.length} ${value.data.slice(0, 40)}` } : {}) });
    differences.push(name);
    if (differences.length <= 5) console.error(name, brief(expected), brief(result));
}

/** A drawing with flat and with noisy parts. */
function drawing(width, height, clear) {
    const pixels = new Uint8Array(width * height * 4).fill(255);
    for (let part = 0; part < 6; part++) {
        const [left, top, color, noise] = [random(width), random(height), [random(256), random(256), random(256), clear ? random(256) : 255], random(3) * 20];
        for (let y = top; y < Math.min(height, top + 1 + random(height)); y++) {
            for (let x = left; x < width; x++) {
                for (let channel = 0; channel < (clear ? 4 : 3); channel++) pixels[(y * width + x) * 4 + channel] = Math.min(255, color[channel] + (noise && random(noise)));
            }
        }
    }
    return new PhotonImage(pixels, width, height);
}

/** The JPEG with a note that says how the camera was held. */
function turned(jpeg, orientation) {
    // A big-endian TIFF directory with a single short: tag 0x112, the orientation.
    const tiff = [..."MM"].map((letter) => letter.charCodeAt(0)).concat([0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
    const note = Buffer.concat([Buffer.from([255, 0xe1, 0, 8 + tiff.length]), Buffer.from("Exif\0\0"), Buffer.from(tiff)]);
    return Buffer.concat([jpeg.subarray(0, 2), note, jpeg.subarray(2)]);
}

const kinds = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
try {
    await native.hello();
    await native.request("init", {});
    const samples = fileURLToPath(new URL("images/", import.meta.url));
    for (const name of readdirSync(samples)) {
        const [bytes, kind] = [readFileSync(join(samples, name)), kinds[name.split(".").at(-1)]];
        for (const [maxWidth, maxHeight] of [[2000, 2000], [16, 2000], [30, 5], [1, 1]]) {
            for (const maxBytes of [500_000, 600]) await same(`${name} in ${maxWidth}x${maxHeight}, ${maxBytes}`, bytes, kind, true, { maxWidth, maxHeight, maxBytes, jpegQuality: 70 });
        }
        for (const mime of [kind, "image/x-other; a=b", " IMAGE/JPG "]) await same(`${name} as ${mime}`, bytes, mime, false);
        await same(`half of ${name}`, bytes.subarray(0, bytes.length / 2), kind);
    }
    for (let orientation = 1; orientation <= 8; orientation++) {
        const bytes = turned(readFileSync(join(samples, "half.jpg")), orientation);
        await same(`turned ${orientation}`, bytes, "image/jpeg", true, { maxWidth: 12, maxHeight: 12 });
        if (orientation > 4) assert.match((await processImage(bytes, "image/jpeg", { resizeOptions: { maxWidth: 12, maxHeight: 12 } })).hints[0], /original 33x17/);
        await same(`turned ${orientation} as BMP`, bytes, "image/bmp");
    }
    for (const size of [[2400, 300], [700, 2100]]) await same(`large ${size}`, drawing(...size, false).get_bytes(), "image/png");
    for (let round = 0; round < 60; round++) {
        const image = drawing(1 + random(300), 1 + random(300), round % 3 === 0);
        const bytes = round % 2 ? image.get_bytes() : image.get_bytes_jpeg(20 + random(80));
        image.free();
        await same(`random ${round}`, bytes, round % 2 ? "image/png" : "image/jpeg", true,
            { maxWidth: 1 + random(300), maxHeight: 1 + random(300), maxBytes: [1000, 20_000, 500_000][random(3)], jpegQuality: 30 + random(70) });
    }
    await same("nothing", Buffer.alloc(0), "image/png");
    await same("text", Buffer.from("hello"), "text/plain");
} finally {
    await native.close();
    rmSync(directory, { recursive: true, force: true });
}
console.log(`${checks} image checks, ${differences.length} differences`);
if (differences.length) process.exitCode = 1;
