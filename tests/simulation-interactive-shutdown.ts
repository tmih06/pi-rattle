import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

interface ShutdownResult {
    code: number;
    seconds: number;
    crashes: { kind: string }[];
    entries: { customType?: string }[];
}

/** How the PTY fixture produces each terminal error that Pi's tests emit by hand. */
export const lostTerminalModes: Record<string, string> = {
    "read EIO": "lost",
    "setRawMode EIO": "tty-eio",
    "setRawMode ENOTTY": "tty-enotty",
    "write EIO": "lost-output",
    "write EPIPE": "write-epipe",
};

export function interactiveShutdown(mode: "signal" | "quit"): Promise<string>;
export function interactiveShutdown(mode: string): Promise<ShutdownResult>;
export async function interactiveShutdown(mode: string): Promise<string | ShutdownResult> {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    const binary = process.env.PI_RATTLE_RELEASE;
    if (!state || !binary) throw new Error("Native interactive fixture unavailable");
    const fixture = fileURLToPath(new URL("simulation-interactive-shutdown.py", import.meta.url));
    const { stdout } = await run("python3", [fixture, binary, mode], { timeout: 15000 });
    const result: string | ShutdownResult = JSON.parse(stdout);
    state.sessions.push({ operations: 1, replies: new Set([`interactive.shutdown.${mode}`]) });
    return result;
}

export function shutdownOrder(transcript: string): string[] {
    const markers = [
        ["dispose", "Extension error: Extension event handler failed"],
        ["stop", "\x1b[?1049l"],
    ] as const;
    return markers.map(([action, marker]) => ({ action, at: transcript.indexOf(marker) }))
        .filter(({ at }) => at >= 0).sort((a, b) => a.at - b.at).map(({ action }) => action);
}
