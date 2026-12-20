import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { clearTimeout as clearTimer, setTimeout as setTimer } from "node:timers";

const startDeadline = setTimer;
const cancelDeadline = clearTimer;

export class NativeSimulation {
    #child;
    #pending = new Map();
    #next = 0;
    #exit;
    #closed;
    #fault;
    #stderr = "";
    operations = 0;
    callbacks = new Map();

    constructor(binary, cwd) {
        this.#child = spawn(binary, [], { cwd, stdio: ["pipe", "pipe", "pipe"] });
        this.#child.stderr.setEncoding("utf8").on("data", (text) => {
            this.#stderr = (this.#stderr + text).slice(-4096);
        });
        this.#child.on("error", (error) => this.#fail(error));
        this.#child.stdin.on("error", (error) => this.#fail(error));
        const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
        lines.on("line", (line) => {
            try {
                const response = JSON.parse(line);
                if (response.kind === "callback") {
                    void this.#answerCallback(response);
                    return;
                }
                const request = this.#pending.get(response.id);
                if (!request || ("result" in response) === ("error" in response)) {
                    throw new Error("Unexpected native simulation response");
                }
                this.#pending.delete(response.id);
                cancelDeadline(request.timer);
                if (response.error) {
                    request.reject(new Error(`Native ${response.error.code}: ${response.error.message}`));
                } else {
                    if (request.method.startsWith("session.")) this.operations++;
                    request.resolve(response.result);
                }
            } catch (error) {
                this.#fail(error);
                this.#child.kill("SIGKILL");
            }
        });
        this.#exit = new Promise((resolve) => {
            this.#child.once("close", (code, signal) => {
                if (this.#pending.size || code !== 0 || signal || !this.#closed || this.#stderr) {
                    this.#fail(new Error(`Native simulation exited (${code ?? signal}): ${this.#stderr}`));
                }
                resolve();
            });
        });
    }

    async #answerCallback({ callback, args }) {
        const run = this.callbacks.get(callback);
        let reply;
        try {
            if (!run) throw new Error("Unknown simulation callback");
            reply = JSON.stringify({ callback, result: await run(...args) });
        } catch {
            reply = JSON.stringify({ callback, error: "Simulation callback failed" });
        }
        if (!this.#fault) this.#child.stdin.write(reply + "\n");
    }

    #fail(error) {
        this.#fault ??= error;
        for (const request of this.#pending.values()) {
            cancelDeadline(request.timer);
            request.reject(this.#fault);
        }
        this.#pending.clear();
    }

    request(method, params = null) {
        if (this.#fault) return Promise.reject(this.#fault);
        const id = ++this.#next;
        const line = JSON.stringify({ id, method, params }) + "\n";
        return new Promise((resolve, reject) => {
            const timer = startDeadline(() => {
                this.#fail(new Error(`Native simulation timed out: ${method}`));
                this.#child.kill("SIGKILL");
            }, 3000);
            this.#pending.set(id, { method, resolve, reject, timer });
            this.#child.stdin.write(line);
        });
    }

    async hello() {
        if ((await this.request("hello", 1)) !== 1) throw new Error("Wrong simulation protocol version");
    }

    close() {
        this.#closed ??= this.#finish();
        return this.#closed;
    }

    async #finish() {
        const timeout = startDeadline(() => {
            this.#fail(new Error("Native simulation did not exit"));
            this.#child.kill("SIGKILL");
        }, 3500);
        try {
            await this.request("close");
        } finally {
            this.#child.stdin.end();
            await this.#exit;
            cancelDeadline(timeout);
        }
        if (this.#fault) throw this.#fault;
    }
}
