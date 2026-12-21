import http.server
import json
import os
import pathlib
import pty
import select
import signal
import subprocess
import tempfile
import termios
import threading
import time


class Provider(http.server.BaseHTTPRequestHandler):
    prompts = []

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        content = request["messages"][-1]["content"]
        if isinstance(content, list):
            content = "".join(block.get("text", "") for block in content)
        self.prompts.append(content)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"role": "assistant", "content": "fixture reply"}, None), ({}, "stop")]:
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1,
                     "model": "demo", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *args):
        pass


def run(command, cwd, env, mode, exit_signal=None):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (28, 100))
    original = termios.tcgetattr(slave)
    child = subprocess.Popen([*command, "--model", "fixture/demo", "--no-session", "--no-extensions",
                              "--no-mcp", "--tui-mode", mode], stdin=slave, stdout=slave, stderr=slave,
                             cwd=cwd, env=env)
    output = bytearray()

    def read_until(marker):
        deadline = time.monotonic() + 10
        while marker not in output:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
                raise AssertionError(f"Missing {marker!r}: {output!r}")
            output.extend(os.read(master, 8192))

    try:
        read_until(b"\x1b[?2004h")
        if exit_signal is not None:
            child.send_signal(exit_signal)
        else:
            os.write(master, b"hexx\x7f\x7fllo\r")
            read_until(b"fixture reply")
            os.write(master, b"\x1b[200~two\nlines\x1b[201~\r")
            first_end = len(output)
            # Do not reuse the first turn's reply as the readiness signal for the second.
            while b"fixture reply" not in output[first_end:]:
                assert select.select([master], [], [], 10)[0], output
                output.extend(os.read(master, 8192))
            os.write(master, b"\x04")
        read_until(b"\x1b[?2004l")
        assert child.wait(timeout=10) == (128 + exit_signal if exit_signal is not None else 0), output
        assert termios.tcgetattr(slave) == original, "Raw mode was not restored"
        if mode == "fullscreen":
            read_until(b"\x1b[?1049l")
            assert b"\x1b[?1049h" in output, output
        return bytes(output)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(master)
        os.close(slave)


root = pathlib.Path(__file__).resolve().parents[1]
candidate = pathlib.Path(os.environ.get("PI_CANDIDATE", root / "build/pi")).resolve()
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with tempfile.TemporaryDirectory(prefix="interactive-pty-", dir=root / "build") as directory:
        agent = pathlib.Path(directory, "agent")
        agent.mkdir()
        env = {**os.environ, "TERM": "xterm-256color", "NO_COLOR": "1", "PI_OFFLINE": "1",
               "PI_CODING_AGENT_DIR": str(agent)}
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
            "apiKey": "fixture-key", "models": [{"id": "demo"}],
        }}}))
        run([str(candidate)], directory, env, "regular")
        assert Provider.prompts == ["hello", "two\nlines"], Provider.prompts
        run([str(candidate)], directory, env, "fullscreen", signal.SIGTERM)
        print("Native interactive PTY: edited and pasted prompts reached the mock provider; raw mode restored on EOF key and SIGTERM")
finally:
    server.shutdown()
    server.server_close()
