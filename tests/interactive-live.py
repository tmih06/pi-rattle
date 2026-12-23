"""Drives Pi and the port through runs that are watched while they happen, and compares their screens."""

import copy
import difflib
import email
import http.server
import json
import os
import pathlib
import pty
import queue
import re
import select
import signal
import socket
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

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
        # Model lists by provider, as status and models. A list waits for its turn until the scenario releases it.
        self.catalogs = {}
        self.released = threading.Semaphore(0)
        # What a gateway like Radius says: its models, and one answer after the other to requests for tokens.
        self.gateway = {}
        self.tokens = queue.Queue()
        threading.Thread(target=self.serve_forever, daemon=True).start()


class Provider(http.server.BaseHTTPRequestHandler):
    """Streams what the scenario puts in `chunks`, up to END. A number is the status of a refusal."""

    def do_GET(self):
        if self.path.startswith("/api/models/providers/"):
            status, models = self.server.catalogs.get(self.path.split("/")[-1].split("?")[0], (404, []))
            if status == 200:
                self.server.released.acquire(timeout=30)
            body = json.dumps(models).encode()
            self.send_response(status)
            self.send_header("Last-Modified", "Fri, 01 Jan 2100 10:20:30 GMT")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:  # The program gave up waiting.
                pass
            return
        origin = f"http://127.0.0.1:{self.server.server_port}"
        if self.path.startswith("/radius/"):
            if self.path == "/radius/v1/config":
                self.server.released.acquire(timeout=30)
                return self.answer(*self.server.gateway["config"])
            return self.answer(200, {"authorizationEndpoint": f"{origin}/authorize?old=1"})
        known = self.path == "/.well-known/oauth-authorization-server"
        body = json.dumps({"issuer": origin, "authorization_endpoint": f"{origin}/authorize", "token_endpoint": f"{origin}/token",
                           "response_types_supported": ["code"], "code_challenge_methods_supported": ["S256"]}).encode() if known else b""
        self.send_response(200 if known else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path == "/locked":
            self.send_response(401)
            self.send_header("WWW-Authenticate", "Bearer")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/messages":
            asked = json.loads(body)
            self.server.requests.put([self.headers["Authorization"], *[message_text(message) for message in asked["context"]["messages"] if message["role"] == "user"]])
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            # The credits of a plan last for one prompt.
            first = len(asked["context"]["messages"]) < 4
            self.send_header("x-radius-credit-pool", "plan" if first else "payg")
            self.end_headers()
            usage = {"input": 5, "output": 2, "cacheRead": 0 if first else 15, "cacheWrite": 0, "totalTokens": 7 if first else 22, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0.5}}
            for event in ({"type": "start"}, {"type": "text_start", "contentIndex": 0}, {"type": "text_delta", "contentIndex": 0, "delta": "Hi from Radius."},
                          {"type": "text_end", "contentIndex": 0, "content": "Hi from Radius."}, {"type": "done", "reason": "stop", "usage": usage}):
                self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
            return
        if self.path == "/radius/v1/bug-reports":
            form = email.message_from_bytes(b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body)
            files = {part.get_filename(): part.get_payload(decode=True).decode() for part in form.get_payload()}
            kinds = {part.get_filename(): part.get_content_type() for part in form.get_payload()}
            self.server.requests.put([str(self.headers["Authorization"]), str(kinds), *report_lines(files)])
            return self.answer(*self.server.gateway["reports"].pop(0))
        if self.path.startswith("/radius/v1/artifacts?"):
            self.server.requests.put([self.path, self.headers["Authorization"], self.headers["Content-Type"], *report_lines({"session.jsonl": body.decode()})])
            return self.answer(*self.server.gateway["artifact"])
        if self.path == "/radius/v1/oauth/device":
            return self.answer(200, {"device_code": "secret", "user_code": "ABCD-EFGH", "verification_uri": f"http://127.0.0.1:{self.server.server_port}/device",
                                     "expires_in": 60, "interval": 1})
        if self.path == "/radius/v1/oauth/token":
            form = urllib.parse.parse_qs(body.decode())
            self.server.requests.put(sorted(f"{name}={'...' if name in ('code_verifier', 'redirect_uri') else value[0]}" for name, value in form.items()))
            return self.answer(*self.server.tokens.get(timeout=30))
        request = json.loads(body)
        self.server.requests.put([message_text(message) for message in request["messages"] if message["role"] == "user"])
        try:
            chunk = self.next_chunk()
        except (ConnectionResetError, queue.Empty):  # The request was given up, or the scenario ended.
            return
        if isinstance(chunk, int):
            body = json.dumps({"error": {"message": "unknown field" if chunk == 422 else "overloaded"}}).encode()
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
                chunk = self.next_chunk()
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError, queue.Empty):
            pass

    def next_chunk(self):
        """Waits for what the scenario sends next, unless the client gave this request up: then it is for another one."""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if select.select([self.connection], [], [], 0)[0] and not self.connection.recv(1, socket.MSG_PEEK):
                raise ConnectionResetError
            try:
                return self.server.chunks.get(timeout=0.02)
            except queue.Empty:
                pass
        raise queue.Empty

    def answer(self, status, content):
        body = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def log_message(self, *_args):
        pass


def report_lines(files):
    """The files of a bug report or a shared session without what differs from run to run and between the two programs."""
    lines = []
    for name, content in files.items():
        lines.append(f"--- {name}")
        documents = [json.loads(line) for line in content.splitlines()] if name.endswith("jsonl") else [json.loads(content)] if name.endswith("json") else [content]
        for document in documents:
            if isinstance(document, dict) and "environment" in document:
                # Pi names Node.js here, and lists its built-in extensions as hidden ones.
                document["environment"].update(userAgent="...", runtime="...")
                document["extensions"] = [extension for extension in document["extensions"] if not extension["hidden"]]
                document["environment"]["piEnvironmentVariables"] = [name for name in document["environment"]["piEnvironmentVariables"] if name != "PI_SKIP_VERSION_CHECK"]
                document["settings"]["global"].pop("lastChangelogVersion", None)
            text = document if isinstance(document, str) else json.dumps(document, indent=1, ensure_ascii=False)
            text = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}", "UUID", text)
            text = re.sub(r'("(?:id|parentId|entryId)": )"[0-9a-f]{8}"', r'\1"ID"', text)
            text = re.sub(r'"durationMs": \d+', '"durationMs": 0', text)
            text = re.sub(r"\d{4}-\d\d-\d\dT[\d:.]+Z", "TIME", re.sub(r"\b\d{13}\b", "TIME", text))
            lines += re.sub(r"127\.0\.0\.1:\d+", "HOST", re.sub(r"(/pi-live-[^/]*/)[01]\b", r"\1N", text)).split("\n")
    return lines


def message_text(message):
    content = message["content"]
    return content if isinstance(content, str) else "".join(block.get("text", "") for block in content)


def delta(finish=None, **fields):
    return {"id": "live", "choices": [{"index": 0, "delta": fields, "finish_reason": finish}]}


def tool_calls(*calls):
    """A reply that calls tools by their names and arguments."""
    return ("feed", delta(tool_calls=[{"index": index, "id": f"call-{index}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                                      for index, (name, args) in enumerate(calls)]), delta("tool_calls"), END)


def bash_call(command):
    return delta(tool_calls=[{"index": 0, "id": "call", "type": "function",
                              "function": {"name": "bash", "arguments": json.dumps({"command": command})}}])


DOCS = """import { createInterface } from "node:readline";
const names = ["search", "read_page", ...Array.from({ length: 14 }, (_, index) => `tool_${index}`)];
const answer = ({ name, arguments: given }) => name === "search" ? { content: [{ type: "text", text: `Found\\t${given.query}` }] }
    : name === "read_page" ? { content: [{ type: "text", text: Array.from({ length: 12 }, (_, index) => `line ${index} ${"word ".repeat(index * 4)}`).join("\\n") }] }
    : name === "tool_1" ? { content: [] } : { content: [{ type: "text", text: "No such page" }], isError: true };
createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "docs", version: "1" } }
        : method === "tools/call" ? answer(JSON.parse(line).params)
        : { tools: names.map((name) => ({ name, description: `Does ${name}.\\nIn detail.`, inputSchema: { type: "object" } })) };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
"""


def unique_theme():
    """A theme in which every token has a color of its own, so that a wrong token shows."""
    schema = json.loads((pi_root / "packages/coding-agent/src/modes/interactive/theme/dark.json").read_text())
    return {"name": "unique", "colors": {token: 20 + index for index, token in enumerate(schema["colors"])}}


# What every scenario can be run with besides: another theme, or a terminal that tells its colors.
VARIANTS = {
    "dark": {"arguments": ["--use-theme", "dark"]},
    "light": {"arguments": ["--use-theme", "light"]},
    "unique": {"arguments": ["--use-theme", "unique"], "themes": [unique_theme()]},
    "colors": {"colors": "dark"},
    "light colors": {"colors": "light"},
}


def color_answer(ask, colors):
    """What a terminal says about one of its colors."""
    light = colors == "light"
    if ask.startswith(b"4;"):
        index = int(ask[2:])
        return f"\x1b]4;{index};rgb:{(index * 37 + 60) % 256:02x}/{(index * 91 + 30) % 256:02x}/{(index * 53 + 90) % 256:02x}\x07".encode()
    return b"\x1b]%s;%s\x07" % (ask, (b"rgb:1a1a/1c1c/2222" if (ask == b"10") == light else b"rgb:f0f0/eeee/e6e6"))


class Screen:
    """A running program with a terminal around it."""

    def __init__(self, command, scenario, directory):
        self.server = Server()
        self.name = "Pi" if command[0] == "node" else "Rattle"
        agent = directory / "agent"
        agent.mkdir(parents=True)
        project = directory / "project"
        project.mkdir()
        files = scenario.get("files", [])
        for name in files:
            path = project / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(files[name] if isinstance(files, dict) else "")
        models = scenario.get("models", [{"id": "demo", "reasoning": True}, {"id": "other", "name": "Other model"}])
        (agent / "models.json").write_text(json.dumps({"providers": {} if models is None else {"fixture": {
            "baseUrl": f"http://127.0.0.1:{self.server.server_port}/v1", "api": "openai-completions", "apiKey": "key",
            "models": models}}}))
        (agent / "settings.json").write_text(json.dumps({"quietStartup": True, **scenario.get("settings", {})}))
        if "accounts" in scenario:
            (agent / "auth.json").write_text(json.dumps(scenario["accounts"]))
            (agent / "models-store.json").write_text(json.dumps({"radius": {"checkedAt": 5, "source": "https://radius.pi.dev", "models": [
                {**listed("first"), "api": "pi-messages", "provider": "radius", "baseUrl": f"http://127.0.0.1:{self.server.server_port}/v1"}]}}))
        # The servers of an mcp.json for the agent and one for the project. Without them there is no MCP support.
        servers = scenario.get("mcp")
        if servers:
            (directory / "docs.mjs").write_text(DOCS)
            (project / ".pi").mkdir()
            for path, content in zip((agent, project / ".pi"), servers):
                (path / "mcp.json").write_text(json.dumps({"mcpServers": content}).replace("PORT", str(self.server.server_port)).replace("$DIR", str(directory)))
        self.agent = agent
        self.colors = scenario.get("colors")
        self.asked = 0
        for theme in scenario.get("themes", []):
            (agent / "themes").mkdir(exist_ok=True)
            (agent / "themes" / f"{theme['name']}.json").write_text(json.dumps(theme))
        self.signs_in = scenario.get("signs in", False)
        env = {key: value for key, value in os.environ.items() if not key.startswith("AWS_") and not key.endswith("_API_KEY")}
        env.update(scenario.get("environment", {}))
        env.update(TERM="xterm-256color", NO_COLOR="1", PI_OFFLINE="1", PI_CODING_AGENT_DIR=str(agent), HOME=str(directory),
                   SHELL="/bin/bash", PI_PACKAGE_DIR=str(pi_root / "packages/coding-agent"))
        if "programs" in scenario:
            programs = directory / "programs"
            programs.mkdir()
            for name, script in scenario["programs"].items():
                (programs / name).write_text("#!/bin/sh\n" + script)
                (programs / name).chmod(0o755)
            env["TMPDIR"] = str(directory)
            env["PATH"] = f"{programs}:{env['PATH']}"
        if "crashes" in scenario:
            (agent / "crashes.json").write_text(json.dumps(scenario["crashes"]))
        if "catalogs" in scenario:
            self.server.catalogs = scenario["catalogs"]
            del env["PI_OFFLINE"]
            env.update(PI_RATTLE_CATALOG_URL=f"http://127.0.0.1:{self.server.server_port}", PI_SKIP_VERSION_CHECK="1")
            if self.name == "Pi":
                command = [command[0], "--import", str(root / "tests/catalog-preload.mjs"), *command[1:]]
        self.server.gateway = copy.deepcopy(scenario.get("gateway", {}))
        for answer in self.server.gateway.get("tokens", []):
            self.server.tokens.put(answer)
        extensions = []
        for index, extension in enumerate(scenario.get("extensions", [])):
            path = pi_root / "packages/coding-agent/examples/extensions" / extension
            if "\n" in extension:
                path = directory / f"own-{index}.ts"
                path.write_text(extension)
            extensions += ["--extension", str(path)]
        self.master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (ROWS, 100))
        self.child = subprocess.Popen([*command, *scenario.get("arguments", ["--model", "fixture/demo"]), *([] if servers else ["--no-extensions"]), *extensions, *([] if servers else ["--no-mcp"]),
                                       *([] if scenario.get("saved") else ["--no-session"]), "--tui-mode", scenario.get("mode", "regular")], stdin=slave, stdout=slave, stderr=slave, cwd=project, env=env, process_group=0)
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
            self.tell_colors()

    def tell_colors(self):
        """Answers what the program asks about the terminal's colors, if the scenario's terminal does that."""
        if not self.colors:
            return
        start = self.asked
        for match in re.finditer(rb"\x1b\](1[01]|4;\d+);\?\x07|\x1b\[c", bytes(self.output[start:])):
            os.write(self.master, color_answer(match[1], self.colors) if match[1] else b"\x1b[?62;22c")
            self.asked = start + match.end()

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
            row = re.sub(r"\b\d+ms\b", "Nms", row)
            row = re.sub(r"\b[0-9a-f]{8}-[0-9a-f]{4}-([47])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\b", r"ID \1", row)
            row = re.sub(r'^("?)~/project', r"\1PROJECT", row)
            row = re.sub(r"127\.0\.0\.1:\d+", "HOST", row)
            # Each sign-in has its own address, which fills several rows.
            if self.signs_in:
                row = re.sub(r"^\"> [\w%&=.:/?+-]{40,}.*", "ADDRESS", row)
                row = re.sub(r"(\"| )[\w%&=.:/?+-]{40,}(?= *\")", r"\1ADDRESS", row)
                row = re.sub(r"^\" [0-9a-f-]{1,40} +\".*", "ADDRESS", row)
            # The names of Pi's partners change their colors while they are selected.
            row = re.sub(r"^(\" → (?:Sign in with )?(?:Radius|OpenRouter).*\").*", r"\1", row)
            rows.append(re.sub(r"(/pi-live-[^/]*/)[01]\b", r"\1N", row))
        return rows

    def request(self):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                return self.server.requests.get_nowait()
            except queue.Empty:
                # A program that writes much waits until that is read.
                self.pump(0.05)
        raise AssertionError(f"{self.name} made no request:\n" + "".join(self.rows()))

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
            elif kind == "release":
                for _ in range(values[0]):
                    self.server.released.release()
            elif kind == "browser":
                # The user allows the sign-in, and the browser goes back to the program, or the user copies where it was sent.
                address = re.findall(rb"\x1b\]8;[^;]*;(http://[^\x1b\x07]*/authorize[^\x1b\x07]*)", self.output)[-1].decode()
                asked = {name: value[0] for name, value in urllib.parse.parse_qs(urllib.parse.urlsplit(address).query).items()}
                target = asked["redirect_uri"] + "?" + urllib.parse.urlencode({"state": asked["state"], **values[0]})
                if len(values) > 1:
                    os.write(self.master, f"\x1b[200~{target}\x1b[201~".encode())
                else:
                    try:
                        status = urllib.request.urlopen(target, timeout=10).status
                    except urllib.error.HTTPError as error:
                        status = error.code
                    frames.append([f"{status} {sorted(set(asked) - {'state'})}\n"])
            elif kind == "file":
                kept = json.dumps(json.loads((self.agent / values[0]).read_text()), indent=2)
                frames.append([re.sub(r"\d{13}", "TIME", re.sub(r"127\.0\.0\.1:\d+", "HOST", line)) + "\n" for line in kept.split("\n")])
            elif kind == "colors of":
                page = (self.agent.parent / "project" / values[0]).read_text()
                frames.append([f"{line.strip()}\n" for line in sorted(re.findall(r"^\s*(--\w+: .*);$", page, re.M))])
            elif kind == "archive":
                path, = (self.agent.parent / "project").glob("pi-bug-report-*.zip")
                with zipfile.ZipFile(path) as archive:
                    assert archive.testzip() is None
                    frames.append([line + "\n" for line in report_lines({name: archive.read(name).decode() for name in archive.namelist()})])
                path.unlink()
            elif kind == "theme":
                (self.agent / "themes").mkdir(exist_ok=True)
                (self.agent / "themes" / f"{values[0]}.json").write_text(values[1] if isinstance(values[1], str) else json.dumps(values[1]))
            elif kind == "appearance":
                # The terminal turns light or dark, and tells it to a program that asked for that.
                self.colors = values[0] and self.colors and values[0]
                assert (b"\x1b[?2031h" in self.output) == values[1], (self.name, values)
                os.write(self.master, b"\x1b[?997;%dn" % (2 if values[0] == "light" else 1))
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


def listed(id, **changes):
    """A model as pi.dev lists it."""
    return {"id": id, "name": f"Name of {id}", "api": "openai-completions", "baseUrl": "http://127.0.0.1:9/v1", "reasoning": False, "input": ["text"],
            "cost": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0}, "contextWindow": 1000, "maxTokens": 100, **changes}


# Two that the program told of before, one that is new, and one that is no record.
CRASHES = [{"timestamp": "2100-01-01T10:20:30.000Z", "version": "1.0.0", "kind": kind, "message": message, "stack": None, "sessionFile": None, "cwd": "/", **more}
           for kind, message, more in (("fatal_error", "first", {"notified": True}), ("terminal_lost", "gone", {}), ("fatal_error", "last", {"notified": True}))] + [{}]
# A gateway like Radius, and the account that a sign-in gives.
GATEWAY = {"catalogs": {}, "signs in": True}
OFFERED = {"baseUrl": "http://127.0.0.1:9/v1", "models": [{key: value for key, value in listed(id).items() if key not in ("api", "baseUrl")} for id in ("first", "second")]}
TOKENS = {"access_token": "access", "refresh_token": "refresh", "expires_in": 3600, "scope": "gateway offline_access"}


def after_each(*keys):
    """Types one key after the other and looks at the screen after each."""
    return [step for key in keys for step in (("type", key), ("sleep", 0.35), ("screen",))]


def exchange(*prompts):
    """Sends the last prompt after the earlier ones and answers it."""
    return [("type", prompts[-1] + "\r"), ("request", list(prompts)), ANSWER, ("sleep", 0.6)]


# A conversation with a tool call in its second turn.
TALK = [*exchange("first prompt"), ("type", "run it\r"), ("request", ["first prompt", "run it"]),
        ("feed", bash_call("echo output"), delta("tool_calls"), END), ("request", ["first prompt", "run it"]), ANSWER, ("sleep", 0.6)]

# A run that waits for the rest of its reply.
RUNNING = [*exchange("first prompt"), ("type", "hello\r"), ("request", ["first prompt", "hello"]), ("feed", delta(role="assistant", content="Some text")), ("wait", "Some text"), ("sleep", 0.3)]
REST = [("feed", delta(content=" and more."), delta("stop"), END), ("sleep", 0.6), ("screen",)]

EDITING = [*exchange("hello"), *after_each("some text", "\x07", "more", "\x07", "\x03")]

WIDGETS = """
import { Text } from "@earendil-works/pi-tui";
export default (pi) => {
    let ticks = 0;
    pi.registerShortcut("ctrl+f1", { description: "Notes a key", handler: (ctx) => { ctx.ui.notify("pressed"); } });
    pi.on("session_start", (event, ctx) => {
        ctx.ui.setStatus("b", "second"); ctx.ui.setStatus("a", ctx.ui.theme.fg("success", "first"));
        ctx.ui.setWorkingMessage("Reading minds"); ctx.ui.setWorkingIndicator({ frames: ["*"] }); ctx.ui.setHiddenThinkingLabel("Pondering");
    });
    const command = (name, run) => pi.registerCommand(name, { handler: async (args, ctx) => run(ctx.ui, ctx) });
    command("widgets", (ui) => { ui.setWidget("one", ["first line", ui.theme.fg("accent", "second line")]); ui.setWidget("two", (tui, theme) => new Text(theme.bold("drawn"), 3, 1)); });
    command("more", (ui) => { ui.setWidget("below", Array.from({ length: 12 }, (_, index) => `row ${index}`), { placement: "belowEditor" }); ui.setWidget("one", ["changed"]); });
    command("footer", (ui, ctx) => ui.setFooter((tui, theme, data) => ({ invalidate() {}, render: (width) => [theme.fg("dim", "-".repeat(width)), `${ctx.model.id} ${[...data.getExtensionStatuses().values()].join("|")}`, "third"] })));
    command("header", (ui) => ui.setHeader(() => new Text("My header", 1, 1)));
    command("tick", (ui) => {
        let tui;
        ui.setWidget("ticks", (given) => { tui = given; return { invalidate() {}, render: () => [`tick ${ticks}`] }; });
        const timer = setInterval(() => { if (++ticks === 3) clearInterval(timer); tui.requestRender(); }, 100);
    });
    command("clear", (ui) => { for (const key of ["one", "two", "below", "ticks"]) ui.setWidget(key, undefined); ui.setFooter(undefined); ui.setHeader(undefined); });
};
"""
RENDERERS = """
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
export default (pi) => {
    const command = (name, run) => pi.registerCommand(name, { handler: async (args, ctx) => run(ctx) });
    pi.registerMessageRenderer("fancy", (message, { expanded }, theme) => new Text(theme.fg("accent", `<<${message.content}>>`) + (expanded ? " in full" : ""), 1, 0));
    pi.registerEntryRenderer("note", (entry, { expanded }, theme) => new Text(theme.fg("warning", `note ${entry.data.text}`), 1, 0));
    pi.registerEntryRenderer("broken", () => { throw new Error("no way"); });
    command("say", () => pi.sendMessage({ customType: "fancy", content: "hello", display: true }));
    command("plain", () => pi.sendMessage({ customType: "simple", content: "some **bold** text", display: true }));
    command("note", () => { pi.appendEntry("note", { text: "well" }); pi.appendEntry("unseen", {}); });
    command("broken", () => pi.appendEntry("broken", {}));
    const parameters = Type.Object({ word: Type.Optional(Type.String()), list: Type.Optional(Type.Array(Type.Number())) });
    const execute = async (id, { word }) => ({ content: [{ type: "text", text: Array.from({ length: 14 }, (_, index) => `${word} ${index}`).join("\\n") }], details: { word } });
    pi.registerTool({ name: "drawn", description: "d", parameters, execute, renderCall: (args, theme) => new Text(theme.bold("drawn ") + args.word, 0, 0),
        renderResult: (result, { expanded }, theme) => new Text(expanded ? "all of it" : theme.fg("success", result.details.word), 0, 0) });
    pi.registerTool({ name: "undrawn", description: "d", parameters, execute });
    pi.registerTool({ name: "framed", description: "d", parameters, execute, renderShell: "self", renderCall: () => new Text("| own frame", 0, 0), renderResult: () => new Text("| own result", 0, 0) });
    pi.registerTool({ name: "fails", description: "d", parameters, execute: async () => { throw new Error("It broke"); } });
};
"""
CUSTOM = """
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Editor, SelectList, Spacer, Text } from "@earendil-works/pi-tui";
export default (pi) => {
    const command = (name, run) => pi.registerCommand(name, { handler: async (args, ctx) => ctx.ui.notify(String(await run(ctx.ui, ctx))) });
    const colors = (theme) => ({ selectedPrefix: (text) => theme.fg("accent", text), selectedText: (text) => theme.fg("accent", text), description: (text) => theme.fg("muted", text), scrollInfo: (text) => theme.fg("dim", text), noMatch: (text) => theme.fg("warning", text) });
    command("pick", (ui) => ui.custom((tui, theme, keys, done) => {
        const box = new Container();
        const list = new SelectList(["one", "two", "three"].map((value) => ({ value, label: value, description: `number ${value}` })), 5, colors(theme));
        list.onSelect = (item) => done(item.value); list.onCancel = () => done("nothing");
        for (const child of [new DynamicBorder((text) => theme.fg("accent", text)), new Text(theme.bold("Pick one"), 1, 0), list, new Spacer(1), new DynamicBorder()]) box.addChild(child);
        return { render: (width) => box.render(width), invalidate: () => box.invalidate(), handleInput: (data) => { list.handleInput(data); tui.requestRender(); } };
    }));
    command("write", (ui) => ui.custom((tui, theme, keys, done) => {
        const editor = new Editor(tui, { borderColor: (text) => theme.fg("accent", text), selectList: colors(theme) });
        editor.onSubmit = (text) => done(JSON.stringify(text));
        return { render: (width) => ["Write:", ...editor.render(width)], invalidate() {}, handleInput: (data) => editor.handleInput(data) };
    }));
    command("count", (ui) => ui.custom((tui, theme, keys, done) => {
        let count = 0;
        const timer = setInterval(() => { if (++count === 3) clearInterval(timer); tui.requestRender(); }, 100);
        return { render: () => [`count ${count}`], invalidate() {}, handleInput: (data) => { if (data === "q") done(count); }, dispose: () => clearInterval(timer) };
    }));
};
"""

def skill(name, description="Does it"):
    return f"---\nname: {name}\ndescription: {description}\n---\nDo it.\n"


RESOURCES = {
    "AGENTS.md": "Be brief.", "../agent/AGENTS.md": "Be kind.", ".pi/APPEND_SYSTEM.md": "Be right.",
    ".pi/skills/zeta/SKILL.md": skill("zeta"), ".pi/skills/Alpha/SKILL.md": skill("Alpha"), ".pi/skills/same/SKILL.md": skill("same"),
    "../agent/skills/same/SKILL.md": skill("same"), "../agent/skills/own/SKILL.md": skill("own"), "../agent/skills/bare/SKILL.md": "---\nname: bare\n---\nNo description.\n",
    ".pi/prompts/review.md": "Review it.", "../agent/prompts/review.md": "Review it all.", "../agent/prompts/Fix.md": "Fix it.",
}
# An extension that changes the theme and draws with all that it knows about one.
THEMER = """import { Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex, mixColors, parseColor, colorToOklch, colorToOkhsl, okhslColor, styleText } from "@earendil-works/pi-tui";
export default function (pi) {
    const facts = (theme) => [`${theme.name} ${theme.appearance} ${theme.getColorMode()}`, theme.style("styled", { fg: "accent", bg: "selectedBg", bold: true, underline: true }) + theme.style(" faint", { fg: "dim", italic: true }) + theme.style(" own", { fg: parseColor("#ff8800") }),
        ["accent", "dim", "text", "toolErrorBg"].map((name) => colorToHex(theme.colors[name])).join(" "), theme.getThinkingBorderColor("high")("high") + theme.getBashModeBorderColor()(" bash")];
    pi.registerCommand("theme", { description: "Changes the theme", handler: async (name, ctx) => {
        if (name === "list") return ctx.ui.notify(ctx.ui.getAllThemes().map((theme) => theme.name).join(" "));
        if (name === "own") {
            const colors = Object.fromEntries(Object.keys(ctx.ui.theme.colors).sort().map((token, index) => [token, index + 40]));
            const ground = Object.keys(colors).filter((token) => token.endsWith("Bg"));
            const own = new Theme(Object.fromEntries(Object.entries(colors).filter(([token]) => !token.endsWith("Bg"))), Object.fromEntries(ground.map((token) => [token, colors[token]])), "256color", { name: "own", dim: ["muted"] });
            ctx.ui.notify(`${JSON.stringify(ctx.ui.setTheme(own))} ${ctx.ui.theme.name}`);
        } else ctx.ui.notify(`${JSON.stringify(ctx.ui.setTheme(name))} ${ctx.ui.theme.name}`);
        ctx.ui.setWidget("facts", (tui, theme) => ({ render: () => facts(theme), invalidate() {} }));
    } });
    pi.registerCommand("facts", { description: "Shows a theme", handler: async (name, ctx) => { const theme = ctx.ui.getTheme(name); ctx.ui.setWidget("facts", theme ? facts(theme) : ["no such theme"]); } });
    pi.registerCommand("colors", { description: "Calculates", handler: async (_, ctx) => {
        const [first, second] = [parseColor("#336699"), parseColor("oklch(70% 0.15 40)")];
        const near = (parts) => Object.values(parts).map((value) => value.toFixed(4)).join(" ");
        ctx.ui.notify([colorToHex(mixColors(first, second, 0.3)), colorToHex(mixColors(first, second, 0.3, "srgb")), near(colorToOklch(first)), near(colorToOkhsl(second)), colorToHex(okhslColor(200, 0.5, 0.6)), styleText("text", { fg: first, bg: second, inverse: true }, "truecolor")].join(" | "));
        for (const wrong of ["#12", "red", 256]) try { parseColor(wrong); } catch (error) { ctx.ui.notify(error.message, "warning"); }
    } });
}
"""


SCENARIOS = {
    "commands during a reply": {**BUILTIN, "steps": [("type", "/model demo\r"), ("wait", "Model: demo"), *RUNNING, *after_each("/session\r", "/name während\r", "/hotkeys\r"), ("type", "/changelog\r"), ("wait", "What's New"), ("sleep", 0.5), *after_each("/copy\r", "/reload\r", "/settings none\r", "/export page.html\r", "/logout\r", "/thinking high\r", "/thinking\r", "\x1b[B\r",
        "/model demo\r", "/model grok\r", "\x1b", "\x10", "\x1b[Z", "\x14", "/model demo\r", "/nonsense\r"), *REST[:1], ("prompts",), ANSWER, *REST[1:], ("type", "/session\r"), ("sleep", 0.4), ("screen",)]},
    "menus during a reply": {**BUILTIN, "steps": [("type", "/model demo\r"), ("wait", "Model: demo"), *RUNNING, *after_each("/settings\r", "auto", "\r", "\x1b", "/scoped-models\r", "\r", "\x13", "\x1b", "/trust\r", "\x1b", "/login\r", "\x1b", "/fork\r", "\x1b", "/resume\r", "\x1b", "/tree\r", "\x1b", "/import\r", "/import x.jsonl\r", "\x1b"), *REST], "saved": True},
    "user's command during a reply": {"steps": [*RUNNING, *after_each("!echo one; sleep 3; echo two\r", "!ls\r", "\x03", "next\r"), ("sleep", 2.6), ("screen",),
        *after_each("!!echo hidden\r"), ("feed", delta(content=" and more."), delta("stop"), END), ("prompts",), ("screen",), ANSWER, ("sleep", 0.6), ("screen",), ("type", "last\r"), ("prompts",), ANSWER, ("sleep", 0.6), ("screen",)]},
    "user's command that outlives a reply": {"steps": [*RUNNING, *after_each("!echo one; sleep 3; echo two\r"), *REST, ("wait", "two"), ("sleep", 0.3), ("screen",), *after_each("!echo a; sleep 30\r", "\x1b"), ("sleep", 0.3), ("screen",)]},
    "a prompt beside the user's command": {"steps": [*exchange("first prompt"), *after_each("!echo one; sleep 2.5; echo two\r"), ("type", "hello\r"), ("request", ["first prompt", "hello"]), ("feed", delta(role="assistant", content="Some text")), ("wait", "Some text"), ("screen",),
        ("wait", "two"), ("sleep", 0.3), ("screen",), *REST, *after_each("!sleep 20\r", "/session\r"), ("type", "/quit\r"), ("exit",)]},
    "a new session during a reply": {"steps": [*RUNNING, *after_each("/new\r"), *exchange("again"), ("screen",)], "saved": True},
    "a fork during a reply": {"steps": [*RUNNING, *after_each("/fork\r", "\x1b[A", "\r"), ("sleep", 0.4), ("screen",)], "saved": True},
    "another place in the tree during a reply": {"steps": [*RUNNING, *after_each("/tree\r", "\x1b[A", "\x1b[A", "\r", "\r"), ("sleep", 0.4), ("screen",)], "saved": True},
    "another model for the rest of a run": {**BUILTIN, "steps": [("type", "/model demo\r"), ("wait", "Model: demo"), *RUNNING, *after_each("/model gpt-6.2-sol\r", "/model demo\r", "/thinking high\r"),
        ("feed", bash_call("echo output"), delta("tool_calls"), END), ("prompts",), ANSWER, ("sleep", 0.6), ("screen",)], "saved": True},
    "what is new in an update": {"settings": {"lastChangelogVersion": "1.9.99"}, "steps": [("screen",), ("file", "settings.json")]},
    "what is new in one line": {"settings": {"lastChangelogVersion": "v1.8.0-beta.1", "collapseChangelog": True}, "steps": [("screen",), *exchange("hello")]},
    "choosing a theme": {"themes": [unique_theme()], "colors": "dark", "steps": [*TALK, *after_each(
        "/settings\r", "theme", "\r", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b", "\r", "\x1b[B\x1b[B", "\r", "\r", "\x1b[B", "\r", "\r", "\x1b[A", "\r", "\x1b[B", "\r", "\x1b", "\x1b"),
        ("appearance", "light", True), ("sleep", 0.5), ("screen",), ("appearance", "dark", True), ("sleep", 0.5), ("screen",), ("file", "settings.json"), ("type", "/quit\r"), ("exit",)]},
    "a theme for light and one for dark terminals": {"themes": [unique_theme()], "settings": {"theme": "light/unique"}, "saved": True, "steps": [
        ("screen",), *TALK, ("appearance", "light", True), ("sleep", 0.4), ("screen",), ("type", "/export page.html\r"), ("wait", "exported"), ("screen",), ("colors of", "page.html"), ("type", "/reload\r"), ("wait", "Reloaded"), ("screen",)]},
    "a theme that changes while it is shown": {"themes": [unique_theme()], "settings": {"theme": "unique", "quietStartup": False}, "steps": [
        ("screen",), *TALK, ("theme", "unique", {**unique_theme(), "colors": {**unique_theme()["colors"], "text": 200, "accent": "#ff0000", "mdHeading": 33, "userMessageBg": 22}}), ("sleep", 1), ("screen",),
        ("theme", "unique", "{ broken"), ("sleep", 1), ("screen",), ("type", "/reload\r"), ("wait", "Reloaded"), ("screen",), ("appearance", "light", False), ("sleep", 0.3), ("screen",)]},
    "themes that do not work": {"themes": [{"name": "half", "colors": {"accent": "#12"}}, unique_theme()],
        "settings": {"theme": "gone", "quietStartup": False}, "files": {"more/first.json": json.dumps(unique_theme()), "more/second.json": "[]", "more/third.json": json.dumps({"name": "a/b"})}, "arguments": ["--model", "fixture/demo", "--theme", "more", "--theme", "nothing.json", "--theme", "a.txt"],
        "steps": [("screen",), ("type", "/settings\r"), ("screen",), ("type", "theme\r"), ("screen",)]},
    "themes from extensions": {"themes": [unique_theme()], "extensions": [THEMER], "colors": "light", "steps": [
        *TALK, *after_each("/facts dark\r", "/facts none\r", "/theme list\r", "/theme unique\r", "/theme none\r", "/theme system\r", "/theme own\r", "/theme light\r", "/theme system\r", "/colors\r"), ("file", "settings.json"), ("type", "/export page.html\r"), ("wait", "exported"), ("screen",), ("colors of", "page.html")], "saved": True},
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
        ("type", " prompt\r"), ("request", ["hello", "next prompt"]), ANSWER, ("wait", "All done"), ("screen",),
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
    "newer model lists": {**BUILTIN, "catalogs": {"openai": (200, [listed("gpt-6.2-new"), listed("gpt-6.2-sol", name="Another name")]), "xai": (200, [listed("grok-new")])}, "steps": [
        *after_each("/model\r"), ("release", 1), *after_each("\x1b[B", "\t"), ("release", 1), ("wait", "refreshed."), ("screen",), *after_each("new", "\x1b")]},
    "newer models to cycle through": {**BUILTIN, "arguments": ["--model", "demo"], "ready": "demo", "catalogs": {"openai": (200, [listed("aaa-new")])}, "steps": [
        *after_each("/scoped-models\r", "\x1b[B\x1b[B\r"), ("release", 1), ("wait", "refreshed."), ("screen",), *after_each("aaa", "\x1b")]},
    "a model that only a newer list has": {**BUILTIN, "arguments": ["--model", "demo"], "ready": "demo", "catalogs": {"openai": (200, [listed("aaa-new")])}, "steps": [
        ("type", "/model aaa-new\r"), ("wait", "Refreshing"), ("screen",), ("release", 1), ("wait", "Model: aaa-new"), ("screen",), *after_each("/model aaa\r", "\x1b")]},
    "model lists that fail": {**BUILTIN, "arguments": ["--model", "demo"], "ready": "demo", "catalogs": {"openai": (503, [])}, "steps": [
        ("sleep", 1), ("type", "/model\r"), ("wait", "Could not"), ("screen",), *after_each("\x1b"), ("type", "/scoped-models\r"), ("wait", "Could not"), ("screen",),
        *after_each("\x1b"), ("type", "/model nothing-like-it\r"), ("wait", "searching"), ("sleep", 0.5), ("screen",)]},
    "signing in while the lists are down": {"catalogs": {"openai": (500, []), "groq": (404, [])}, "steps": [
        ("type", "/login openai\r"), ("sleep", 0.3), ("type", "\x1b[B\r"), ("sleep", 0.3), ("type", "secret\r"), ("wait", "using cached"), ("screen",),
        ("type", "/login groq\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), *after_each("secret\r")]},
    "signing in to Radius with the browser": {**GATEWAY, "gateway": {"config": (200, OFFERED), "tokens": [(200, TOKENS)]}, "steps": [
        ("type", "/login radius\r"), ("sleep", 0.3), ("screen",), ("type", "\r"), ("sleep", 0.3), ("screen",), ("type", "\r"), ("wait", "to cancel"), ("screen",),
        ("browser", {"code": "one"}), ("wait", "Configure"), ("prompts",), ("screen",), ("file", "auth.json"), ("type", "\r"), ("wait", "Reloaded"), ("screen",), ("file", "mcp.json"),
        ("release", 9), ("sleep", 1), *after_each("/model second\r", "\x1b"), ("file", "models-store.json")]},
    "signing in to Radius by hand": {**GATEWAY, "gateway": {"config": (500, {}), "tokens": [(200, TOKENS)]}, "steps": [
        ("type", "/login\r"), ("sleep", 0.3), ("screen",), ("type", "\x1b[B\x1b[B\r"), ("sleep", 0.3), ("type", "\r"), ("wait", "to cancel"),
        ("browser", {"code": "one"}, "by hand"), ("sleep", 0.3), ("screen",), ("type", "\r"), ("wait", "Configure"), ("prompts",), ("screen",), *after_each("\x1b"),
        ("release", 9), ("sleep", 1), ("screen",), *after_each("/logout\r", "\r")]},
    "signing in to Radius with a code": {**GATEWAY, "gateway": {"config": (200, OFFERED), "tokens": [(400, {"error": "authorization_pending"}), (200, TOKENS)]}, "steps": [
        ("type", "/login radius\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), ("type", "\x1b[B\r"), ("wait", "ABCD"), ("screen",),
        ("wait", "Configure"), ("prompts",), ("prompts",), ("screen",), ("type", "\x1b"), ("sleep", 0.3), ("screen",)]},
    "sign-ins to Radius that fail": {**GATEWAY, "gateway": {"tokens": [(400, {"error": "invalid_grant", "error_description": "No"}), (500, "x"), (400, {"error": "access_denied"})]}, "steps": [
        ("type", "/login radius\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), *after_each("\x1b"), ("type", "\r"), ("sleep", 0.3), ("type", "\r"), ("wait", "to cancel"),
        ("browser", {"error": "denied", "error_description": "Not you"}), ("wait", "Failed to"), ("screen",),
        ("type", "/login radius\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), ("type", "\r"), ("wait", "to cancel"), ("browser", {"code": "one"}), ("wait", "Failed to"), ("screen",),
        ("type", "/login radius\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), ("type", "\r"), ("wait", "to cancel"), ("type", "nonsense\r"), ("wait", "Failed to"), ("screen",),
        ("type", "/login radius\r"), ("sleep", 0.3), ("type", "\r"), ("sleep", 0.3), ("type", "\r"), ("wait", "to cancel"), *after_each("\x1b", "\x1b"),
    ]},
    "sharing with Radius": {"catalogs": {}, "gateway": {"config": (200, OFFERED), "artifact": (200, {"artifact": {"canonical_url": "https://radius.pi.dev/a/1"}})},
        "accounts": {"radius": {"type": "api_key", "key": "secret"}}, "steps": [("release", 9), *exchange("hello"),
        ("type", "/share\r"), ("prompts",), ("wait", "Share URL"), ("screen",)]},
    "sharing that Radius refuses": {"catalogs": {}, "gateway": {"config": (200, OFFERED), "artifact": (413, {"error": "too large"})},
        "accounts": {"radius": {"type": "api_key", "key": "secret"}}, "steps": [("release", 9), ("type", "/share\r"), ("prompts",), ("wait", "Failed"), ("screen",)]},
    "sharing as a gist": {"saved": True, "programs": {"gh": "case $1 in auth) ;; *) test -s \"$4\" && echo \"$1 $2 $3 ${4##*/}\" >&2; sleep 1; echo https://gist.github.com/someone/abc123;; esac\n"}, "steps": [
        ("type", "/share\r"), ("wait", "Failed"), ("screen",), *exchange("hello"), ("type", "/share\r"), ("wait", "Creating gist"), ("screen",), ("wait", "Share URL"), ("screen",),
        ("type", "/share\r"), ("wait", "Creating gist"), ("type", "\x1b"), ("sleep", 0.3), ("screen",)]},
    "sharing as a gist that fails": {"saved": True, "programs": {"gh": "case $1 in auth) ;; *) echo 'HTTP 422: no space' >&2; exit 1;; esac\n"}, "steps": [
        *exchange("hello"), ("type", "/share\r"), ("wait", "Failed"), ("screen",)]},
    "sharing without an account": {"programs": {"gh": "exit 1\n"}, "steps": [*exchange("hello"), ("type", "/share\r"), ("wait", "logged in"), ("screen",)]},
    "a bug report as a file": {"saved": True, "settings": {"apiToken": "secret", "deviceId": "secret", "npmCommand": ["https://me:secret@example.com/a?api_key=1&b=c d"]}, "crashes": CRASHES, "steps": [
        ("screen",), *exchange("hello"), ("type", "again\r"), ("feed", 422), ("wait", "/bug"), ("screen",), ("type", "more\r"), ("feed", 422), ("sleep", 1), ("screen",),
        ("type", "/bug it broke\r"), ("wait", "Report a bug"), ("screen",), ("type", " badly\r"), ("wait", "Include the"), ("screen",), ("type", "\r"), ("wait", "Upload Report"), ("screen",),
        ("type", "\r"), ("sleep", 0.5), ("screen",), ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "\r"), ("wait", "Include the"), ("type", "\r"), ("wait", "Upload Report"),
        ("type", "\x1b[B\r"), ("wait", "Report ID"), ("screen",), ("archive",)]},
    "a bug report that is given up": {"steps": [
        ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "\x1b"), ("sleep", 0.3), ("screen",), ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "\r"), ("wait", "Include the"),
        ("type", "\x1b[B\r"), ("wait", "Attach a summary"), ("screen",), ("type", "\x1b[B\r"), ("wait", "Upload Report"), ("screen",), ("type", "\x1b[B\x1b[B\r"), ("sleep", 0.3), ("screen",)]},
    "a bug report with a summary": {"catalogs": {}, "gateway": {"config": (200, OFFERED), "reports": [(200, {"ok": True, "bug_report": {"id": "report-1"}})]}, "arguments": ["--model", "fixture/demo"],
        "models": [{"id": "demo", "reasoning": True}], "accounts": {"radius": {"type": "api_key", "key": "secret"}}, "steps": [("release", 9), *exchange("hello"),
        ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "odd\r"), ("wait", "Include the"), ("type", "\x1b[B\r"), ("wait", "Attach a summary"), ("type", "\r"), ("wait", "Upload Report"), ("type", "\r"),
        ("wait", "Writing summary"), ("prompts",), ("screen",), ("feed", delta(content="It broke."), delta("stop"), END), ("prompts",), ("wait", "report-1"), ("screen",)]},
    "a bug report that is refused": {"catalogs": {}, "gateway": {"config": (200, OFFERED), "reports": [(429, {"ok": False, "description": "Too many reports"}), (502, {})]}, "steps": [("release", 9),
        ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "\r"), ("wait", "Include the"), ("type", "\r"), ("wait", "Upload Report"), ("type", "\r"), ("prompts",), ("wait", "Upload failed"), ("screen",), ("type", "\r"),
        ("wait", "Report ID"), ("screen",), ("archive",), ("type", "/bug\r"), ("wait", "Report a bug"), ("type", "\r"), ("wait", "Include the"), ("type", "\r"), ("wait", "Upload Report"), ("type", "\r"),
        ("wait", "Bad Gateway"), ("screen",), ("type", "\x1b"), ("sleep", 0.3), ("screen",)]},
    "a Radius account whose token is over": {**GATEWAY, "accounts": {"radius": {"type": "oauth", "access": "old", "refresh": "spent", "expires": 5}},
        "gateway": {"config": (500, {}), "tokens": [(200, TOKENS)]}, "arguments": ["--model", "radius/first", "--offline"], "ready": "first", "steps": [
        *after_each("hello\r"), ("prompts",), ("prompts",), ("type", "more\r"), ("prompts",), ("sleep", 0.5), ("screen",), ("file", "auth.json")]},
    "a Radius account that cannot be renewed": {**GATEWAY, "accounts": {"radius": {"type": "oauth", "access": "old", "refresh": "spent", "expires": 5}},
        "gateway": {"config": (500, {}), "tokens": [(400, {"error": "invalid_grant"})] * 9}, "arguments": ["--model", "radius/first", "--offline"], "ready": "first", "steps": [
        *after_each("hello\r"), ("sleep", 1), ("screen",)]},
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
        ("type", "\x1b"), ("wait", "summarization cancelled"), ("screen",),
        *after_each("\r", "\x1b[B\x1b[B\r", "some", "\x1b", "\x1b[B\x1b[B\r", "Keep it\x1b\r short", "\r"), ("prompts",), ("feed", 400), ("sleep", 0.6), ("screen",),
        ("type", "\x1b"), ("sleep", 0.6), ("type", "\x1b\x1b"), ("sleep", 0.6), ("screen",),
        *after_each("\x1b[A", "\r", "\x1b[B\r"), ("prompts",), ("feed", delta(content="What **happened**.")), ("feed", delta("stop"), END),
        ("wait", "Navigated"), ("screen",), *after_each("\x0f", "\x03", "/tree\r"),
    ]},
    "pasting an image": {"environment": {"WAYLAND_DISPLAY": "w", "DISPLAY": ""}, "programs": {"wl-paste": f"case $1 in --list-types) printf 'text/plain\\nimage/webp\\nimage/png;x=1\\n';; *) [ \"$2\" = 'image/png;x=1' ] && cat {root}/tests/images/palette.png;; esac\n"}, "steps": [
        ("type", "!cksum "), ("type", "\x16"), ("sleep", 0.7), ("screen",), *after_each("\r"), ("type", "see \x16"), ("sleep", 0.7), ("screen",)]},
    "pasting an image of another type": {"environment": {"DISPLAY": ":0", "WAYLAND_DISPLAY": ""}, "programs": {"xclip": f"case $4 in TARGETS) echo image/bmp;; *) cat {root}/tests/images/plain.bmp;; esac\n"}, "steps": [
        ("type", "!head -c 26 \x16"), ("sleep", 1), ("type", " | cksum\r"), ("sleep", 0.6), ("screen",)]},
    "pasting text": {"environment": {"DISPLAY": ":0", "WAYLAND_DISPLAY": ""}, "programs": {"xclip": "case $4 in TARGETS) echo STRING;; *) printf 'one\\ttab\\r\\ntwo';; esac\n"}, "steps": [
        ("type", "some text\x1b[D\x1b[D\x16"), ("sleep", 0.7), ("screen",), *after_each("\x1f", "\x03"), *RUNNING, ("type", "\x16"), ("sleep", 0.7), ("screen",), *REST]},
    "pasting nothing": {"environment": {"DISPLAY": ":0", "WAYLAND_DISPLAY": ""}, "programs": {"xclip": "exit 1\n", "xsel": "exit 1\n"}, "steps": [("type", "some\x16"), ("sleep", 0.7), ("screen",)]},
    "editing elsewhere": {"environment": {"VISUAL": "sed -i -e s/some/other/ -e $aend"}, "steps": EDITING},
    "editing elsewhere from the full screen": {"mode": "fullscreen", "environment": {"VISUAL": "sed -i -e s/some/other/ -e $aend"}, "steps": EDITING},
    "an editor that fails": {"settings": {"externalEditor": "false --wait"}, "steps": after_each("some", "\x07", " text")},
    "an editor that is missing": {"environment": {"EDITOR": "no-such-editor"}, "steps": after_each("some", "\x07", "/quit")},
    "suspended": {"steps": [*exchange("hello"), ("type", "text"), ("sleep", 0.3), ("type", "\x1a"), ("stopped", True), ("sleep", 0.6), ("screen",), *after_each("more", "\x03")]},
    "suspended from the full screen": {"mode": "fullscreen", "steps": [
        *exchange("hello"), ("type", "text"), ("sleep", 0.3), ("type", "\x1a"), ("stopped", False), ("sleep", 0.6), ("screen",), *after_each("more", "\x03")]},
    "what extensions show around the prompt": {"extensions": [WIDGETS], "steps": [
        ("screen",), *after_each("/widgets\r", "/more\r", "/footer\r", "text", "\x1b[1;5P", "\x03", "/header\r"), ("type", "/tick\r"), ("sleep", 0.8), ("screen",), *after_each("/clear\r"),
        ("type", "hello\r"), ("request", ["hello"]), ("wait", "Reading minds"), ("screen",), ("feed", delta(role="assistant", reasoning_content="deep thought")), ("sleep", 0.4), ("type", "\x14"), ("sleep", 0.4), ("screen",),
        ANSWER, ("sleep", 0.6), ("screen",),
    ]},
    "what extensions draw in the transcript": {"extensions": [RENDERERS], "steps": [
        *after_each("/say\r", "/plain\r", "/note\r", "/broken\r"),
        ("type", "use them\r"), ("prompts",),
        ("feed", *[delta(tool_calls=[{"index": index, "id": f"call-{index}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}])
                   for index, (name, arguments) in enumerate([("drawn", {"word": "one"}), ("undrawn", {"word": "two", "list": [1, 2]}), ("framed", {"word": "three"}), ("fails", {}), ("read", {"path": "nothing.txt"})])], delta("tool_calls"), END),
        ("prompts",), ANSWER, ("sleep", 0.6), ("screen",), *after_each("\x0f", "\x0f"),
    ]},
    "an extension's own screen": {"extensions": [CUSTOM], "steps": [
        *after_each("draft", "\x03", "/pick\r", "\x1b[B", "\x1b[B", "\r", "/pick\r", "\x1b", "/write\r", "some text", "\x1b[D\x1b[D", "X", "\x1b[200~pasted\nlines\x1b[201~", "\r"), ("type", "/count\r"), ("sleep", 0.8), ("screen",), *after_each("q"),
    ]},
    "what was loaded": {"files": RESOURCES, "extensions": ["todo.ts", "plan-mode", "session-name.ts"], "settings": {"quietStartup": False}, "ready": "Extensions", "arguments": ["--model", "fixture/demo", "--approve"], "steps": [
        ("sleep", 0.6), ("screen",), *after_each("\x0f", "\x0f", "/new\r"),
    ]},
    "what was loaded, in full": {"files": RESOURCES, "settings": {"quietStartup": "header"}, "ready": "Prompts", "arguments": ["--model", "fixture/demo", "--verbose", "--approve"], "steps": [
        ("sleep", 0.6), ("screen",), *after_each("\x0f", "\x0f"),
    ]},
    "what could not be loaded": {"files": RESOURCES, "extensions": ["export default (pi) =>\n    pi.registerCommand('model', { description: 'Own', handler() {} });"], "ready": "warnings", "arguments": ["--model", "fixture/demo", "--approve"], "steps": [
        ("sleep", 0.6), ("screen",),
    ]},
    # Pi's own examples, as people use them.
    "example extensions around the prompt": {"extensions": ["widget-placement.ts", "status-line.ts", "custom-footer.ts", "custom-header.ts", "working-indicator.ts", "hidden-thinking-label.ts"], "steps": [
        ("screen",), *after_each("/footer\r", "/working-indicator dot\r", "/thinking-label Musing\r", "/builtin-header\r"),
        ("type", "\x14hello\r"), ("request", ["hello"]), ("feed", delta(role="assistant", reasoning_content="hm")), ("sleep", 0.5), ("screen",), ANSWER, ("sleep", 0.6), ("screen",), *after_each("/footer\r", "/working-indicator reset\r"),
    ]},
    "example extensions with screens": {"extensions": ["todo.ts", "tools.ts", "preset.ts", "plan-mode", "message-renderer.ts", "entry-renderer.ts"], "steps": [
        *after_each("/tools\r", "\x1b[B", "\r", "\x1b", "/todos\r", "\x1b", "/status fine\r", "/status-card\r", "/plan\r", "\x1b\x10", "/preset\r"),
    ]},
    "example extensions that ask": {"extensions": ["question.ts", "questionnaire.ts"], "steps": [
        ("type", "ask me\r"), ("request", ["ask me"]),
        ("feed", delta(tool_calls=[{"index": 0, "id": "call-0", "type": "function", "function": {"name": "question", "arguments": json.dumps({"question": "Which one?", "options": [{"label": "First", "description": "the first"}, {"label": "Second"}]})}}]), delta("tool_calls"), END),
        ("sleep", 0.6), ("screen",), *after_each("\x1b[B", "\x1b[B", "\r", "my own", "\r"), ("request", ["ask me"]),
        ("feed", delta(tool_calls=[{"index": 0, "id": "call-1", "type": "function", "function": {"name": "questionnaire", "arguments": json.dumps({"questions": [
            {"id": "a", "label": "Size", "prompt": "How big?", "options": [{"value": "s", "label": "Small"}, {"value": "l", "label": "Large"}]},
            {"id": "b", "prompt": "What color?", "options": [{"value": "r", "label": "Red"}]}]})}}]), delta("tool_calls"), END),
        ("sleep", 0.6), ("screen",), *after_each("\r", "\x1b[B", "\r", "blue", "\r", "\r"), ("request", ["ask me"]), ANSWER, ("sleep", 0.6), ("screen",),
    ]},
    "managing MCP servers": {"arguments": ["--model", "fixture/demo", "--approve"], "mcp": (
        {"docs": {"command": "node", "args": ["$DIR/docs.mjs"], "exposure": "direct", "toolExposure": {"read_*": "codemode"}},
         "locked": {"url": "http://127.0.0.1:PORT/locked"}, "off": {"command": "node", "args": ["$DIR/docs.mjs"], "enabled": False}, "odd": {}},
        {"off": {"exposure": "deferred"}, "own": {"command": "node", "args": ["$DIR/docs.mjs"]}}), "steps": [
        ("sleep", 1.5), ("screen",), *after_each("/mcp what\r", "/mcp logout nobody\r", "/mcp logout docs\r", "/mcp reconnect off\r", "/mcp\r", "\x1b[B", "\r", "\r", "\x1b[B", "\x1b[A\x1b[A", "\x1b"),
        *after_each("\x1b[B\x1b[B", "\r", "\x1b[B", "\r", "\x1b[B\x1b[B\x1b[B", "\r"), ("sleep", 0.8), ("screen",),
        *after_each("\x1b[A\x1b[A", "\r"), ("sleep", 0.8), ("screen",), *after_each("\x1b", "\x1b[B\x1b[B\x1b[B", "\r", "\r"), ("sleep", 0.8), ("screen",), *after_each("\x1b", "\x1b"),
        ("type", "/mcp reconnect docs\r"), ("sleep", 1), ("screen",), ("type", "/mcp reconnect\r"), ("sleep", 0.5), ("screen",), ("type", "\r"), ("sleep", 0.8), ("screen",),
    ]},
    "MCP tools": {"arguments": ["--model", "fixture/demo", "--approve"], "mcp": ({"my.docs": {"command": "node", "args": ["$DIR/docs.mjs"], "exposure": "direct"}}, {}), "steps": [
        ("sleep", 1.5), ("type", "look\r"), ("request", ["look"]),
        tool_calls(("mcp__my_docs__search", {"query": "pi"}), ("mcp__my_docs__read_page", {"url": "https://docs.test/" + "long/" * 25, "deep": {"levels": [1, 2]}}), ("mcp__my_docs__tool_1", {}),
                   ("mcp__my_docs__tool_2", {"text": "two\nlines"}), ("mcp__other__thing", {"a": 1})),
        ("request", ["look"]), ANSWER, ("sleep", 0.6), ("screen",), ("type", "\x0f"), ("sleep", 0.4), ("screen",),
    ]},
    "codemode scripts": {"arguments": ["--model", "fixture/demo", "--approve"], "mcp": ({"docs": {"command": "node", "args": ["$DIR/docs.mjs"]}}, {}), "steps": [
        ("sleep", 1.5), ("type", "count\r"), ("request", ["count"]),
        tool_calls(("codemode", {"code": "// Counts.\nconst found = await tools.mcp__docs__search({ query: \"pi\" });\ntext(found);\n" + "".join(f"text('row {row}');\n" for row in range(12))})),
        ("request", ["count"]), tool_calls(("codemode", {"code": "for (let row = 0; row < 10; row++) await tools.mcp__docs__search({ query: \"q\".repeat(row * 12) }).catch(() => {});\nawait tools.mcp__docs__tool_2({});"}),
                                           ("codemode", {"code": "return 1"})),
        ("request", ["count"]), ANSWER, ("sleep", 0.6), ("screen",), ("type", "\x0f"), ("sleep", 0.4), ("screen",),
        ("type", "wait\r"), ("request", ["count", "wait"]), tool_calls(("codemode", {"code": "await tools.bash({ command: \"echo start; sleep 1.6\" });"})), ("sleep", 0.6), ("screen",), ("sleep", 0.8), ("screen",),
        ("request", ["count", "wait"]), ANSWER, ("sleep", 0.6), ("screen",),
    ]},
    "messages of a new session": {"settings": {"quietStartup": False}, "extensions": ["""
export default (pi) => {
    pi.on("session_start", ({ reason }, ctx) => {
        // Pi writes the text of its latest status over earlier ones when it draws them again.
        if (reason !== "reload") ctx.ui.notify("notified " + reason);
        if (reason !== "startup") pi.sendMessage({ customType: "session-start", content: "custom from " + reason, display: true });
    });
    pi.registerCommand("fresh", { handler: (args, ctx) => ctx.newSession() });
};
"""], "steps": [("sleep", 0.5), ("screen",), ("type", "/new\r"), ("sleep", 0.8), ("screen",), ("type", "/fresh\r"), ("sleep", 0.8), ("screen",), ("type", "/reload\r"), ("sleep", 1.2), ("screen",)]},
    "signing in to an MCP server": {"signs in": True, "arguments": ["--model", "fixture/demo", "--approve"], "mcp": (
        {"locked": {"url": "http://127.0.0.1:PORT/locked", "oauth": {"clientId": "fixture-client"}}}, {}), "steps": [
        ("sleep", 1.5), ("screen",), ("type", "/mcp\r"), ("screen",), ("type", "\r"), ("screen",), ("type", "\r"), ("wait", "Approve access"), ("screen",),
        *after_each("some", "\x7f\x7f", "\x1b[D", "X", "\x01", "\x0b", "\r"), ("type", "\x1b"), ("sleep", 0.5), ("screen",), *after_each("\x1b", "\x1b"),
        ("type", "/mcp login locked\r"), ("wait", "Approve access"), ("type", "http://127.0.0.1/callback?code=a&state=wrong\r"), ("sleep", 0.8), ("screen",),
    ]},
    "leaving": {"steps": [
        ("type", "some text"), ("sleep", 0.2), ("type", "\x03"), ("sleep", 0.6), ("screen",),
        ("type", "\x03"), ("sleep", 0.1), ("type", "\x03"), ("exit",),
    ]},
    "leaving during a run": {"steps": [
        ("type", "hello\r"), ("request", ["hello"]), ("feed", delta(role="assistant", content="Half")), ("wait", "Half"),
        ("type", "\x04"), ("exit",),
    ]},
}


def compare(name, variant=None):
    scenario = SCENARIOS[name]
    if variant:
        added = VARIANTS[variant]
        scenario = {**scenario, **added, "arguments": [*scenario.get("arguments", ["--model", "fixture/demo"]), *added.get("arguments", [])]}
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
    names = sys.argv[1:]
    variant = names.pop(0)[2:] if names and names[0].startswith("--") else None
    names = names or list(SCENARIOS)
    failed = False
    gate = threading.Semaphore(4)
    lines = {}

    def work(name):
        with gate:
            try:
                difference = compare(name, variant)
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
