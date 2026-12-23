"""Drives Pi and the port through runs that are watched while they happen, and compares their screens."""

import difflib
import http.server
import json
import os
import pathlib
import pty
import queue
import re
import select
import signal
import subprocess
import sys
import tempfile
import termios
import threading
import time

from pty_screen import rendered_screen

root = pathlib.Path(__file__).resolve().parent.parent
candidate = pathlib.Path(os.environ.get("PI_CANDIDATE", root / "build/pi")).resolve()
pi_root = pathlib.Path(os.environ.get("PI_ROOT", root.parent / "pi")).resolve()
ROWS = 34
END = object()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Provider)
        self.requests = queue.Queue()
        self.chunks = queue.Queue()
        threading.Thread(target=self.serve_forever, daemon=True).start()


class Provider(http.server.BaseHTTPRequestHandler):
    """Streams what the scenario puts in `chunks`, up to END. A number is the status of a refusal."""

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.put([message_text(message) for message in request["messages"] if message["role"] == "user"])
        try:
            chunk = self.server.chunks.get(timeout=30)
        except queue.Empty:  # The scenario ended while this request was open.
            return
        if isinstance(chunk, int):
            body = json.dumps({"error": {"message": "overloaded"}}).encode()
            self.send_response(chunk)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            while chunk is not END:
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.flush()
                chunk = self.server.chunks.get(timeout=30)
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError, queue.Empty):
            pass

    def log_message(self, *_args):
        pass


def message_text(message):
    content = message["content"]
    return content if isinstance(content, str) else "".join(block.get("text", "") for block in content)


def delta(finish=None, **fields):
    return {"id": "live", "choices": [{"index": 0, "delta": fields, "finish_reason": finish}]}


def bash_call(command):
    return delta(tool_calls=[{"index": 0, "id": "call", "type": "function",
                              "function": {"name": "bash", "arguments": json.dumps({"command": command})}}])


class Screen:
    """A running program with a terminal around it."""

    def __init__(self, command, scenario, directory):
        self.server = Server()
        self.name = "Pi" if command[0] == "node" else "Rattle"
        agent = directory / "agent"
        agent.mkdir(parents=True)
        project = directory / "project"
        project.mkdir()
        for name in scenario.get("files", []):
            (project / name).parent.mkdir(parents=True, exist_ok=True)
            (project / name).write_text("text\n")
        models = scenario.get("models", [{"id": "demo", "reasoning": True}, {"id": "other", "name": "Other model"}])
        (agent / "models.json").write_text(json.dumps({"providers": {} if models is None else {"fixture": {
            "baseUrl": f"http://127.0.0.1:{self.server.server_port}/v1", "api": "openai-completions", "apiKey": "key",
            "models": models}}}))
        (agent / "settings.json").write_text(json.dumps({"quietStartup": True, **scenario.get("settings", {})}))
        self.agent = agent
        env = {key: value for key, value in os.environ.items() if not key.startswith("AWS_") and not key.endswith("_API_KEY")}
        env.update(scenario.get("environment", {}))
        env.update(TERM="xterm-256color", NO_COLOR="1", PI_OFFLINE="1", PI_CODING_AGENT_DIR=str(agent), HOME=str(directory),
                   SHELL="/bin/bash", PI_PACKAGE_DIR=str(pi_root / "packages/coding-agent"))
        self.master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (ROWS, 100))
        self.child = subprocess.Popen([*command, *scenario.get("arguments", ["--model", "fixture/demo"]), "--no-extensions", "--no-mcp",
                                       "--no-session", "--tui-mode", scenario.get("mode", "regular")], stdin=slave, stdout=slave, stderr=slave, cwd=project, env=env, process_group=0)
        os.close(slave)
        self.output = bytearray()
        self.wait(scenario.get("ready", "demo"))
        # Pi takes prompts only once its startup is over, which shows nothing.
        self.pump(1.5)

    def pump(self, seconds):
        deadline = time.monotonic() + seconds
        while (left := deadline - time.monotonic()) > 0:
            if not select.select([self.master], [], [], left)[0]:
                return
            try:
                self.output.extend(os.read(self.master, 65536))
            except OSError:
                return

    def wait(self, wanted, timeout=12):
        """Waits until the text is on the screen."""
        deadline = time.monotonic() + timeout
        start = getattr(self, "seen", 0)
        while wanted.encode() not in self.output[start:]:
            assert time.monotonic() < deadline, f"{self.name}: {wanted!r} not shown:\n" + "".join(self.rows())
            assert self.child.poll() is None, f"{self.name} exited before {wanted!r}: {self.output[-2000:]!r}"
            self.pump(0.05)

    def rows(self):
        return rendered_screen(bytes(self.output), pi_root, ROWS)

    def snapshot(self):
        self.pump(0.4)
        self.seen = len(self.output)
        rows = []
        for row in self.rows():
            row = re.sub("[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]", "*", row)
            row = re.sub(r"\b\d+(\.\d+)?s\b", "Ns", row)
            row = re.sub(r"\b[0-9a-f]{8}-[0-9a-f]{4}-(7)[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\b", r"ID \1", row)
            row = re.sub(r'^("?)~/project', r"\1PROJECT", row)
            rows.append(re.sub(r"(/pi-live-[^/]*/)[01]/", r"\1N/", row))
        return rows

    def request(self):
        try:
            return self.server.requests.get(timeout=10)
        except queue.Empty:
            self.pump(0.1)
            raise AssertionError(f"{self.name} made no request:\n" + "".join(self.rows())) from None

    def run(self, steps):
        frames = []
        for step in steps:
            kind, *values = step
            if kind == "type":
                os.write(self.master, values[0].encode())
            elif kind == "feed":
                for chunk in values:
                    self.server.chunks.put(chunk)
            elif kind == "request":
                # The prompts that the next request carries.
                assert self.request() == values[0], (self.name, values)
            elif kind == "prompts":
                # The same, to compare instead of to expect.
                frames.append([line + "\n" for prompt in self.request() for line in prompt.split("\n")])
            elif kind == "wait":
                self.wait(values[0])
            elif kind == "stopped":
                # The shell gets the terminal back, and continues the program later. From the full screen, Pi leaves the prompt behind.
                deadline = time.monotonic() + 8
                while pathlib.Path(f"/proc/{self.child.pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "T":
                    assert time.monotonic() < deadline, f"{self.name} did not stop"
                    self.pump(0.05)
                if values[0]:
                    frames.append(self.snapshot())
                os.killpg(self.child.pid, signal.SIGCONT)
            elif kind == "sleep":
                self.pump(values[0])
            elif kind == "screen":
                frames.append(self.snapshot())
            elif kind == "exit":
                deadline = time.monotonic() + 8
                while self.child.poll() is None and time.monotonic() < deadline:
                    self.pump(0.05)
                assert self.child.poll() == 0, f"{self.name} did not exit:\n" + "".join(self.rows())
        return frames

    def close(self):
        if self.child.poll() is None:
            self.child.send_signal(signal.SIGTERM)
            self.pump(1)
            try:
                self.child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.child.kill()
        os.close(self.master)
        self.server.shutdown()


ANSWER = ("feed", delta(content="All done."), delta("stop"), END)
# Two providers of Pi's own model list have a key, and so does the fixture.
BUILTIN = {"arguments": ["--models", "xai/*,gpt-6.2*:high,demo,nothing"], "environment": {"XAI_API_KEY": "key", "OPENAI_API_KEY": "key"},
           "settings": {"quietStartup": False}, "ready": "Model scope"}
MODELS = [
    ("screen",), ("type", "\x10"), ("wait", "Switched to"), ("screen",), ("type", "\x1b[112;6u"), ("sleep", 0.3), ("screen",),
    ("type", "/model gpt-6.2-sol\r"), ("wait", "Model: gpt"), ("screen",), ("type", "/model gpt\r"), ("wait", "Model Name"), ("screen",),
    ("type", "\t"), ("sleep", 0.3), ("screen",), ("type", "\x1b"), ("sleep", 0.3), ("screen",),
]
FILES = ["src/main.ts", "src/lib/main.test.ts", "src/app/[slug]/page.ts", "docs/read me.md", "docs/日本語.md", "README.md", "Makefile", "!date",
         ".hidden/main.txt", "node_modules/main/index.js", ".gitignore"]


def after_each(*keys):
    """Types one key after the other and looks at the screen after each."""
    return [step for key in keys for step in (("type", key), ("sleep", 0.35), ("screen",))]


def exchange(*prompts):
    """Sends the last prompt after the earlier ones and answers it."""
    return [("type", prompts[-1] + "\r"), ("request", list(prompts)), ANSWER, ("sleep", 0.6)]


# A conversation with a tool call in its second turn.
TALK = [*exchange("first prompt"), ("type", "run it\r"), ("request", ["first prompt", "run it"]),
        ("feed", bash_call("echo output"), delta("tool_calls"), END), ("request", ["first prompt", "run it"]), ANSWER, ("sleep", 0.6)]

EDITING = [*exchange("hello"), *after_each("some text", "\x07", "more", "\x07", "\x03")]

SCENARIOS = {
    "reply as it arrives": {"steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("wait", "Working"), ("screen",),
        ("feed", delta(role="assistant", reasoning_content="Let me **think**")), ("wait", "think"), ("screen",),
        ("feed", delta(content="# Title\n\nFirst part")), ("wait", "First part"), ("screen",),
        ("feed", delta(content=" and `more`.\n\n1. one\n   - [x] two\n\n```js\nconst a = 'b'; // c\n```\n\nSee $x^2 \\le y$, last item"), delta("stop"), END), ("wait", "item"), ("screen",),
    ]},
    "thinking blocks hidden": {"steps": [
        ("type", "\x14"), ("wait", "Thinking blocks: hidden"), ("screen",),
        ("type", "hello\r"), ("request", ["hello"]),
        ("feed", delta(role="assistant", reasoning_content="secret thought")), ("wait", "Thinking..."), ("screen",),
        ("type", "\x14"), ("wait", "secret thought"), ("screen",), ANSWER, ("wait", "All done"), ("screen",),
    ]},
    "queued prompts": {"steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", delta(role="assistant", content="Looking")), ("wait", "Looking"),
        ("type", "steer this way\r"), ("wait", "Steering:"), ("type", "and then this\x1b\r"), ("wait", "Follow-up:"), ("screen",),
        ("type", "draft\x1b[1;3A"), ("wait", "Restored 2"), ("screen",),
        ("type", "\x03"), ("sleep", 0.6), ("type", "steer again\r"), ("wait", "Steering:"),
        ("type", "after that\x1b\r"), ("wait", "Follow-up:"),
        ("feed", delta(content=" done."), delta("stop"), END), ("request", ["hello", "steer again"]), ("sleep", 0.3), ("screen",),
        ANSWER, ("request", ["hello", "steer again", "after that"]), ANSWER, ("sleep", 0.5), ("screen",),
        ("type", "\x1b[1;3A"), ("wait", "No queued"), ("screen",),
    ]},
    "interrupted reply": {"steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", delta(role="assistant", content="Half an ans")), ("wait", "Half an ans"),
        ("type", "next\r"), ("wait", "Steering:"), ("type", "\x1b"), ("wait", "Operation aborted"), ("screen",),
        ("type", " prompt\r"), ("feed", END), ("request", ["hello", "next prompt"]), ANSWER, ("wait", "All done"), ("screen",),
    ]},
    "tool output as it arrives": {"steps": [
        ("type", "run it\r"), ("request", ["run it"]),
        ("feed", bash_call("echo first; sleep 1; echo second; sleep 1; echo third"), delta("tool_calls"), END),
        ("wait", "first"), ("screen",), ("wait", "second"), ("screen",), ("request", ["run it"]), ("screen",),
        ANSWER, ("wait", "All done"), ("screen",),
    ]},
    "interrupted tool": {"steps": [
        ("type", "run it\r"), ("request", ["run it"]),
        ("feed", bash_call("echo first; sleep 30"), delta("tool_calls"), END), ("wait", "first"),
        ("sleep", 0.5), ("type", "\x1b"), ("wait", "aborted"), ("sleep", 0.3), ("screen",),
    ]},
    "user's command": {"steps": [
        ("type", "!echo first; sleep 1; echo second; sleep 30\r"), ("wait", "first"), ("screen",),
        ("wait", "second"), ("screen",), ("type", "\x1b"), ("wait", "cancelled"), ("screen",),
        ("type", "!echo half"), ("sleep", 0.2), ("type", "\x1b"), ("sleep", 0.6), ("screen",),
    ]},
    "retry": {"settings": {"retry": {"baseDelayMs": 1500}}, "steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", 529), ("wait", "Retrying"), ("screen",),
        ("request", ["hello"]), ("sleep", 0.3), ("screen",), ANSWER, ("wait", "All done"), ("screen",),
    ]},
    "retry given up": {"settings": {"retry": {"baseDelayMs": 20000}}, "steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", 529), ("wait", "Retrying"),
        ("type", "\x1b"), ("wait", "Retry"), ("sleep", 0.4), ("screen",),
    ]},
    "compaction": {"settings": {"compaction": {"keepRecentTokens": 1}}, "steps": [
        ("type", "hello\r"), ("request", ["hello"]), ANSWER, ("wait", "All done"), ("sleep", 0.3),
        ("type", "again\r"), ("request", ["hello", "again"]), ANSWER, ("sleep", 0.5),
        ("type", "/compact\r"), ("wait", "Compacting"), ("screen",), ("type", "\x1b"), ("wait", "cancelled"), ("screen",),
    ]},
    "thinking level and model keys": {"steps": [
        ("type", "\x1b[Z"), ("wait", "Thinking level"), ("screen",), ("type", "\x1b[Z"), ("sleep", 0.3), ("screen",),
        ("type", "\x10"), ("wait", "Switched to"), ("screen",), ("type", "\x1b[Z"), ("wait", "does not support"), ("screen",),
    ]},
    "models of several providers": {**BUILTIN, "steps": MODELS},
    "models of several providers on the full screen": {**BUILTIN, "mode": "fullscreen", "steps": MODELS},
    "choosing the models to cycle through": {**BUILTIN, "steps": [
        ("type", "/scoped-models\r"), ("wait", "catalogs refreshed"), ("screen",),
        *[step for key in ("\r", "\x1b[B", "\x1b[1;3B", "\x1b[1;3A", "\x1b[6~", "\r", "\x10", "\x10", "sol", "\x01", "\x18", "\x03", "\x13", "\x01", "\x18", "\r")
          for step in (("type", key), ("sleep", 0.3), ("screen",))],
        ("type", "\x1b"), ("sleep", 0.3), ("screen",), ("type", "\x10"), ("sleep", 0.3), ("screen",),
    ]},
    "saved models that are gone": {"settings": {"enabledModels": ["fixture/demo", "fixture/gone:high", "fixture/oth*"]}, "steps": [
        ("screen",), ("type", "/scoped-models\r"), ("wait", "catalogs refreshed"), ("screen",), ("type", "\x1b[A"), ("sleep", 0.3), ("screen",),
        ("type", "\r"), ("sleep", 0.3), ("screen",), ("type", "\x1b"), ("sleep", 0.3), ("type", "\x10"), ("sleep", 0.3), ("screen",),
    ]},
    "suggestions for commands": {**BUILTIN, "steps": after_each(
        "/", "m", "\x1b[B", "\x1b", "o", "\t", "g", "pt", "\x1b[B", "\t", "\x03", "/thinking ", "h", "\r", "\r", "/login ", "open", "\x1b[D\x1b[D\x1b[D\x1b[D",
        "\x1b[D", "\x03", "/zzz", "\x7f\x7f\x7f", "\x1f", "\x03", "/mod", "\x17", "\t", "\x03", " /res", "\t", "\x03")},
    "suggestions for files": {"files": FILES, "steps": after_each(
        "@", "main", "\x1b[B", "\t", "and @s", "\r", "lib", "\t", "\x7f", "\x7f", "\x03", "see (@src/", "app", "\r", "\r", "\x03",
        "@\"docs/re", "\r", "x", "\x1f", "\x1f", "\x03", "@da", "\t", "\x03", "@zzzz", "\x7f", "\x1b", "\x1b", "\x03", "a@b", "\x03", "日本、@日", "\t", "\x03")},
    "paths with Tab": {"files": FILES, "steps": after_each(
        "\t", "\x1b[B\x1b[B", "\t", "\x03", "cat s", "\t", "\t", "\x1b", "ma", "\t", "\x03", "ls ./sr", "\t", "\x03", "ls ../project/M", "\t", "\x03",
        "ls ~/pro", "\t", "\x03", "ls ~", "\t", "\x1b", "\x03", "ls \"docs/", "\t", "r", "\t", "\x03", "look at /et", "\t", "\x03", "ls src/lib/../", "\x03",
        "first\x1b[13;2u/m", "\t", "\x03", "!cat READ", "\t", "\x03", "/etc", "\t", "\x03", "/export d", "\t", "\r", "\x03")},
    "signing in": {"environment": {"XAI_API_KEY": "key"}, "steps": after_each(
        "/login\r", "\x1b[B", "\r\x1b[6~", "\x1b[B", "\x15ope\x1b[B", "\x1b", "\x1b", "/login openai\r", "\x1b[B", "\r", "\x1b", "/login openai\r", "\x1b[B", "\r",
        "sec", "ret\r", "/login anthr\r", "\x7f\x7f\x7f\x7f\x7fcloudfl", "\r", "one\r", "two\r", "three\r", "/login zzz\r", "\x1b", "/login fixture\r", "new\r",
        "/login grok\r", "\x1b", "/logout\r", "op", "\r", "/login groq\r", "\r", "/logout\r", "\x1b")},
    "starting without a model": {"arguments": [], "models": None, "ready": "No models", "steps": [
        ("screen",), *after_each("hello\r", "/model\r", "\x1b", "\x1b[Z", "\x10", "/thinking\r", "\x1b", "/session\r", "/compact\r", "/new\r", "/login cerebras\r", "key\r",
                                 "/login deepseek\r", "key\r", "\x10")]},
    "changing settings": {**BUILTIN, "steps": after_each(
        "/settings\r", "\r", "\x1b[B", " ", "\x1b[B" * 20, "\x1b[B" * 13, "\x1b[A", "\x1b[6~", "\x1b[5~", "timeout", "\r", "\r", "\x7f", "\x15", "padding", "\r\r", "\x1b[B\r", "\x15max", "\r",
        "\x15cache", "\r", "\r", "\x15zzz", "\r", "\x1b", "some text", "\x03", "/", "\x03", "/settings\r", "tui", "\r", "\r", "\x03")},
    "settings with menus of their own": {**BUILTIN, "steps": after_each(
        "/settings\r", "warn", "\r", "\r", "\x1b", "\x15notic", "\r", "\x1b[B", " ", "\x03", "\x15link", "\r", "\x15level", "\r", "\r", "\x1b[B", "\x1b", "\x1b[B", "\x1b[6~", "gpt", "\x1b[D", "\r", "\r", "\x1b",
        "\x15theme", "\r", "\x1b[B", "\r", "\r", "\x1b", "\x1b[B\x1b[B", "\r", "\r", "\x1b[A", "\r", "\r", "\x1b", "\x1b")},
    "session tree": {"steps": [
        *after_each("/tree\r", "\x1b"), *TALK, *after_each(
            "/tree\r", "\x1b[A", "\x1b[A", "\x1b[A", "\x1b[A", "\x1b[A", "\x1b[B", "\x1b[D", "\x1b[C", "\x15", "\x15", "\x14", "\x0c", "\x01", "\x0f", "\x1b[111;6u", "\x04",
            "ru", "n", "zz", "\x7f\x7f", "\x1b", "\x18", "\x1b", "/tree\r", "\r", "/tree\r", "\x1b[A\x1b[A", "\r", "\x1b", "\r", "\r", "\x03"),
        *exchange("first prompt", "another way"), *exchange("first prompt", "another way", "and on"),
        *after_each("/tree\r", "\x1b[1;5D", "\x1b[1;5D", "\x1b[1;5D", "\x1b[1;5D", "\x1b[1;5C", "\x1b[1;5C", "\x1b[1;5C", "\x1b[1;5C", "\x1b[1;5C", "L", "mark\x1b[D", "\r", "T", "\x0c", "\x04",
                    "L", "\x1b", "L", "\x15", "\r", "\x01", "\x18", "\x1b[6~", "\x18", "\x1b[5~", "\r"),
    ]},
    "summarizing a branch": {"settings": {"treeFilterMode": "no-tools"}, "steps": [
        *TALK, *after_each("/tree\r", "\x1b[A", "\r", "\x1b[B", "\r"), ("wait", "Summarizing"), ("screen",), ("prompts",),
        ("type", "\x1b"), ("wait", "summarization cancelled"), ("feed", END), ("screen",),
        *after_each("\r", "\x1b[B\x1b[B\r", "some", "\x1b", "\x1b[B\x1b[B\r", "Keep it\x1b\r short", "\r"), ("prompts",), ("feed", 400), ("sleep", 0.6), ("screen",),
        ("type", "\x1b"), ("sleep", 0.6), ("type", "\x1b\x1b"), ("sleep", 0.6), ("screen",),
        *after_each("\x1b[A", "\r", "\x1b[B\r"), ("prompts",), ("feed", delta(content="What **happened**.")), ("feed", delta("stop"), END),
        ("wait", "Navigated"), ("screen",), *after_each("\x0f", "\x03", "/tree\r"),
    ]},
    "editing elsewhere": {"environment": {"VISUAL": "sed -i -e s/some/other/ -e $aend"}, "steps": EDITING},
    "editing elsewhere from the full screen": {"mode": "fullscreen", "environment": {"VISUAL": "sed -i -e s/some/other/ -e $aend"}, "steps": EDITING},
    "an editor that fails": {"settings": {"externalEditor": "false --wait"}, "steps": after_each("some", "\x07", " text")},
    "an editor that is missing": {"environment": {"EDITOR": "no-such-editor"}, "steps": after_each("some", "\x07", "/quit")},
    "suspended": {"steps": [*exchange("hello"), ("type", "text"), ("sleep", 0.3), ("type", "\x1a"), ("stopped", True), ("sleep", 0.6), ("screen",), *after_each("more", "\x03")]},
    "suspended from the full screen": {"mode": "fullscreen", "steps": [
        *exchange("hello"), ("type", "text"), ("sleep", 0.3), ("type", "\x1a"), ("stopped", False), ("sleep", 0.6), ("screen",), *after_each("more", "\x03")]},
    "leaving": {"steps": [
        ("type", "some text"), ("sleep", 0.2), ("type", "\x03"), ("sleep", 0.6), ("screen",),
        ("type", "\x03"), ("sleep", 0.1), ("type", "\x03"), ("exit",),
    ]},
    "leaving during a run": {"steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", delta(role="assistant", content="Half")), ("wait", "Half"),
        ("type", "\x04"), ("exit",),
    ]},
}


def compare(name):
    scenario = SCENARIOS[name]
    results = []
    with tempfile.TemporaryDirectory(prefix="pi-live-") as directory:
        for index, command in enumerate((["node", str(pi_root / "packages/coding-agent/dist/cli.js")], [str(candidate)])):
            screen = Screen(command, scenario, pathlib.Path(directory, str(index)))
            try:
                results.append(screen.run(scenario["steps"]))
            finally:
                screen.close()
    # The time of day that a label shows can turn between the two runs.
    results = [[[re.sub(r"\b\d\d:\d\d\b", "HH:MM", line) for line in shown] for shown in result] for result in results]
    return "".join("".join(difflib.unified_diff(left, right, fromfile=f"Pi ({name}, screen {index})",
                                                tofile=f"Rattle ({name}, screen {index})"))
                   for index, (left, right) in enumerate(zip(*results, strict=True), 1))


def main():
    names = sys.argv[1:] or list(SCENARIOS)
    failed = False
    gate = threading.Semaphore(4)
    lines = {}

    def work(name):
        with gate:
            try:
                difference = compare(name)
            except Exception as error:
                difference = f"{type(error).__name__}: {error}\n"
            lines[name] = difference

    workers = [threading.Thread(target=work, args=(name,)) for name in names]
    for worker in workers:
        worker.start()
    for name, worker in zip(names, workers):
        worker.join()
        print(f"Live screens differ: {name}\n{lines[name]}" if lines[name] else f"Live screens matched: {name}")
        failed |= bool(lines[name])
    sys.exit(failed)


if __name__ == "__main__":
    main()
