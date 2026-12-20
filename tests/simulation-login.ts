import { NativeSimulation } from "./simulation-client.mjs";

export async function createLoginDialog(provider: string) {
    const state = Reflect.get(globalThis, Symbol.for("pi-rattle.simulation.case"));
    if (!state) throw new Error("Native login dialog used outside a test");
    const native = new NativeSimulation(process.env.PI_RATTLE_SIMULATION, process.cwd());
    state.sessions.push(native);
    state.cleanups.push(() => native.close());
    await native.hello();
    await native.request("login.open", provider);
    let pending: ((value: string) => void) | undefined;
    async function prompt(method: string, message: string, placeholder?: string) {
        await native.request(method, { message, placeholder });
        return new Promise<string>((resolve) => { pending = resolve; });
    }
    return {
        showAuth: (url: string, instructions?: string) => native.request("login.showAuth", { url, instructions }),
        showInfo: (message: string, links: { label?: string; url: string }[]) => native.request("login.showInfo", { message, links }),
        showDetails: (lines: string[]) => native.request("login.showDetails", lines),
        showPrompt: (message: string, placeholder?: string) => prompt("login.showPrompt", message, placeholder),
        showManualInput: (message: string) => prompt("login.showManualInput", message),
        async handleInput(input: string) {
            const result = await native.request("login.handleInput", input);
            if (typeof result === "string") {
                pending?.(result);
                pending = undefined;
            }
        },
        render: (width: number): Promise<string[]> => native.request("login.render", width),
    };
}
