"""Runs the release in a terminal by a script of what to wait for and what to type, and prints what it showed."""

import json
import os
import pathlib
import pty
import re
import select
import subprocess
import sys
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Provider(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        chunks = [{"choices": [{"index": 0, "delta": {"role": "assistant", "content": "fixture reply"}}]},
                  {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}]
        body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body.encode())


def plain(output):
    text = output.decode("utf-8", "replace")
    return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\|\x1b[=>78]", "", text)


def run(binary, spec):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix="pi-terminal-fixture-") as directory:
        root = pathlib.Path(directory)
        agent = root / "agent"
        agent.mkdir()
        (agent / "models.json").write_text(json.dumps({"providers": {} if spec.get("bare") else {"fixture": {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
            "apiKey": "offline-test", "models": [{"id": "demo", "reasoning": True}, {"id": "other"}],
        }}}))
        for name, content in spec.get("files", {}).items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content.replace("$ROOT", directory))
        master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (40, 120))
        env = {**os.environ, "TERM": "xterm-256color", "PI_OFFLINE": "1", "HOME": directory, "PI_CODING_AGENT_DIR": str(agent)}
        # Null takes a variable away.
        env = {name: value for name, value in {**env, **spec.get("env", {})}.items() if value is not None}
        args = [arg.replace("$ROOT", directory) for arg in spec.get("args", [])]
        child = subprocess.Popen([binary, *([] if spec.get("bare") else ["--model", "fixture/demo"]), "--tui-mode", "regular", *args],
                                 cwd=directory, env=env, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        output = bytearray()
        parts = []
        try:
            seen = 0

            def pump(wait):
                if select.select([master], [], [], wait)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        time.sleep(wait)

            def until(ready, what):
                deadline = time.monotonic() + 8
                while not ready():
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"{what}: {plain(output[seen:])[-3000:]}")
                    pump(0.05)

            for step in spec["steps"]:
                (action, value), = step.items()
                if action == "wait":
                    until(lambda: value in plain(output[seen:]), value)
                elif action == "file":
                    until((root / value).exists, value)
                elif action == "write":
                    (root / value[0]).write_text(value[1])
                elif action == "exit":
                    until(lambda: child.poll() is not None, "exit")
                elif action == "running":
                    assert child.poll() is None, "the program ended"
                elif action == "directory":
                    # As a lock that another program holds, or with false gives back.
                    (root / value[0]).mkdir() if value[1] else (root / value[0]).rmdir()
                elif action == "remove":
                    (root / value).unlink()
                elif action == "idle":
                    end = time.monotonic() + value
                    while time.monotonic() < end:
                        pump(0.05)
                else:
                    # What was shown before each thing that is typed.
                    parts.append(plain(output[seen:]))
                    seen = len(output)
                    os.write(master, value.encode())
            parts.append(plain(output[seen:]))
            entries = [json.loads(line) for path in sorted((agent / "sessions").rglob("*.jsonl")) for line in path.read_text().splitlines()]
            files = {str(path.relative_to(root)): path.read_text() for path in [*root.iterdir(), agent / "settings.json", agent / "auth.json"] if path.is_file()}
            return {"raw": output.decode("utf-8", "replace"), "parts": parts, "entries": entries, "files": files, "root": directory, "code": child.poll()}
        finally:
            child.kill()
            child.wait()
            os.close(master)
            server.shutdown()


print(json.dumps(run(sys.argv[1], json.loads(sys.argv[2]))))
