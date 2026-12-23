import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { clearTimeout as clearTimer, setImmediate as nextTurn, setTimeout as setTimer } from "node:timers";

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
    #retryAck;
    #toolSignals = new Map();
    operations = 0;
    replies = new Set();
    callbacks = new Map();
    onBashFixture = () => { throw new Error("Unknown bash fixture"); };
    onEvent = (_event) => {};
    onTool = ({ name }, _signal, _update) => { throw new Error(`Tool ${name} not found`); };

    constructor(binary, cwd, env) {
        this.#child = spawn(binary, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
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
                if (response.kind === "model") {
                    void this.#answerModel(response);
                    return;
                }
                if (response.kind === "tool") {
                    void this.#answerTool(response);
                    return;
                }
                if (response.kind === "bash_fixture") {
                    void this.#answerBashFixture(response);
                    return;
                }
                if (response.kind === "event") {
                    if (response.ack) {
                        const ack = () => {
                            if (!this.#fault) this.#child.stdin.write('{"kind":"ack"}\n');
                        };
                        if (response.delay > 0) {
                            const send = () => {
                                cancelDeadline(timer);
                                this.#retryAck = undefined;
                                ack();
                            };
                            const timer = startDeadline(send, response.delay);
                            this.#retryAck = send;
                        } else {
                            nextTurn(ack);
                        }
                    }
                    this.onEvent(response.event);
                    return;
                }
                const request = this.#pending.get(response.id);
                if (!request || ("result" in response) === ("error" in response)) {
                    throw new Error("Unexpected native simulation response");
                }
                this.#pending.delete(response.id);
                cancelDeadline(request.timer);
                if (request.method === "session.abort" || request.method === "session.abortRetry" ||
                    request.method === "session.abortCompaction") this.#retryAck?.();
                this.replies.add(request.method);
                if (response.error) {
                    const { code, message } = response.error;
                    if (code === "AUTH" && ["session.setModel", "session.prompt"].includes(request.method)) this.operations++;
                    if (code === "TOOL" && request.method === "tool.run") this.operations++;
                    request.reject(new Error(code === "BUSY" ? message : `Native ${code}: ${message}`));
                } else {
                    if (request.method === "tool.run" || request.method === "bash.custom" || request.method === "cli.parse" || request.method === "settings.providerRetry" || request.method === "settings.memory.reload" || request.method === "extensions.loadInline" || request.method.startsWith("resources.") || request.method.startsWith("settings.disk.") || request.method === "text.splitBom" || request.method.startsWith("find.") || (request.method.startsWith("session.") &&
                        request.method !== "session.open" && request.method !== "session.applySettings" &&
                        !request.setup)) this.operations++;
                    if (request.method === "models.getProviderAuthStatus" || request.method === "models.renderSelector" ||
                        request.method === "login.render" || request.method === "models.scopedOrderInput" ||
                        request.method.startsWith("transcript.")) this.operations++;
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
        } catch (error) {
            reply = JSON.stringify({ callback, error: "Simulation callback failed", message: error instanceof Error ? error.message : String(error) });
        }
        if (!this.#fault) this.#child.stdin.write(reply + "\n");
    }

    async #answerModel({ callback, run, args }) {
        let reply;
        try {
            const call = this.callbacks.get(run);
            if (!call) throw new Error("Unknown simulation callback");
            reply = { callback, result: await call(...args) };
        } catch (error) {
            reply = { callback, error: error instanceof Error ? error.message : String(error) };
        }
        if (!this.#fault) this.#child.stdin.write(JSON.stringify(reply) + "\n");
    }

    async #answerTool({ callback, toolCall }) {
        const controller = new AbortController();
        this.#toolSignals.set(callback, controller);
        const send = (frame) => {
            if (!this.#fault && !controller.signal.aborted && this.#toolSignals.has(callback)) {
                this.#child.stdin.write(JSON.stringify({ callback, ...frame }) + "\n");
            }
        };
        try {
            const result = await this.onTool(toolCall, controller.signal, (partialResult) => send({
                update: { type: "tool_execution_update", toolCallId: toolCall.id, toolName: toolCall.name,
                    args: toolCall.arguments, partialResult },
            }));
            send({ result });
        } catch (error) {
            send({ error: error instanceof Error ? error.message : String(error) });
        } finally {
            this.#toolSignals.delete(callback);
        }
    }

    async #answerBashFixture({ callback, args }) {
        const send = (frame) => {
            if (!this.#fault && !this.#closed) this.#child.stdin.write(JSON.stringify({ callback, ...frame }) + "\n");
        };
        try {
            const result = await this.onBashFixture(...args, (chunk) => send({ chunk: [...chunk] }));
            send({ result });
        } catch (error) {
            send({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    #fail(error) {
        this.#fault ??= error;
        this.#retryAck?.();
        for (const controller of this.#toolSignals.values()) controller.abort();
        this.#toolSignals.clear();
        for (const request of this.#pending.values()) {
            cancelDeadline(request.timer);
            request.reject(this.#fault);
        }
        this.#pending.clear();
    }

    // Setup requests answer no assertion, so they do not count as native operations.
    setup(method, params) {
        return this.request(method, params, true);
    }

    request(method, params = null, setup = false) {
        if (this.#fault) return Promise.reject(this.#fault);
        const id = ++this.#next;
        const line = JSON.stringify({ id, method, params }) + "\n";
        return new Promise((resolve, reject) => {
            const timer = startDeadline(() => {
                this.#fail(new Error(`Native simulation timed out: ${method}`));
                this.#child.kill("SIGKILL");
            }, 3000);
            this.#pending.set(id, { method, resolve, reject, timer, setup });
            this.#child.stdin.write(line);
            if (method === "session.abort") {
                for (const controller of this.#toolSignals.values()) controller.abort();
            }
            if (method === "session.abort" || method === "session.abortRetry" || method === "session.abortCompaction") this.#retryAck?.();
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
