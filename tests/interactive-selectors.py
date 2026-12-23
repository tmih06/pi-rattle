#!/usr/bin/env python3
"""Drives the release binary's selectors in a PTY: sessions, imports and their prompts."""
import json
import os
import pathlib
import pty
import re
import select
import signal
import subprocess
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
BINARY = os.environ.get("PI_CANDIDATE", str(ROOT / "build/pi"))
ANSI = re.compile(r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?<>=]*[A-Za-z]|.)")


class Pi:
    def __init__(self, root, *args, cwd=None):
        self.master, slave = pty.openpty()
        env = {**os.environ, "TERM": "xterm-256color", "PI_OFFLINE": "1", "NO_COLOR": "1", "COLUMNS": "120", "LINES": "50",
               "HOME": str(root / "home"), "PI_CODING_AGENT_SESSION_DIR": ""}
        self.child = subprocess.Popen([BINARY, "--agent-dir", root / "agent", "--provider", "demo", "--model", "demo",
                                       "--no-mcp", *args], cwd=cwd or root / "project", env=env, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        self.text = ""

    def read(self, wanted, timeout=8):
        """Waits for text in the output since the last call, and returns that output without styles."""
        deadline = time.monotonic() + timeout
        while wanted not in self.text:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"{wanted!r} not shown in {self.text[-3000:]!r}")
            if select.select([self.master], [], [], min(left, 0.2))[0]:
                try:
                    chunk = os.read(self.master, 65536)
                except OSError:
                    chunk = b""
                if not chunk and self.child.poll() is not None:
                    raise RuntimeError(f"Exited {self.child.returncode} before {wanted!r}: {self.text[-3000:]!r}")
                self.text += ANSI.sub("", chunk.decode("utf-8", "replace"))
        text, self.text = self.text, ""
        return text

    def send(self, keys):
        os.write(self.master, keys.encode())

    def settle(self, seconds=0.3):
        """Reads whatever arrives until the screen is quiet."""
        while select.select([self.master], [], [], seconds)[0]:
            self.text += ANSI.sub("", os.read(self.master, 65536).decode("utf-8", "replace"))
        text, self.text = self.text, ""
        return text

    def close(self):
        self.child.send_signal(signal.SIGTERM)
        self.child.wait(timeout=8)
        os.close(self.master)


def write_session(path, cwd, ident, text, day, **header):
    path.parent.mkdir(parents=True, exist_ok=True)
    stamp = f"2026-01-{day:02}T00:00:00.000Z"
    entries = [{"type": "session", "version": 3, "id": ident, "cwd": str(cwd), "timestamp": stamp, **header},
               {"type": "message", "id": "u" + ident, "parentId": None, "timestamp": stamp,
                "message": {"role": "user", "content": text, "timestamp": 1767225600000 + day * 86400000}}]
    path.write_text("".join(json.dumps(entry) + "\n" for entry in entries))
    return path


def main():
    with tempfile.TemporaryDirectory(prefix="pi-selectors-") as directory:
        root = pathlib.Path(directory).resolve()
        project, other, agent = root / "project", root / "other", root / "agent"
        for path in (project, other, agent, root / "home"):
            path.mkdir()
        (agent / "models.json").write_text(json.dumps({"providers": {"demo": {
            "baseUrl": "http://127.0.0.1:9", "api": "openai-completions", "apiKey": "test", "models": [{"id": "demo"}]}}}))
        encoded = lambda path: agent / "sessions" / f"--{str(path).strip('/').replace('/', '-')}--"
        sessions = encoded(project)
        first = write_session(sessions / "first.jsonl", project, "first", "plan the garden", 2)
        write_session(sessions / "fork.jsonl", project, "fork", "plant the roses", 5, parentSession=str(first))
        write_session(sessions / "third.jsonl", project, "third", "write the letter", 4)
        away = write_session(encoded(other) / "away.jsonl", other, "away", "paint the fence", 3)

        pi = Pi(root)
        pi.read("demo")
        pi.settle()
        pi.send("/resume\r")
        shown = pi.read("write the letter") + pi.settle()
        assert "Resume Session (Current Folder)" in shown and "paint the fence" not in shown, shown
        pi.send("roses")
        pi.settle()
        pi.send("\r")
        pi.read("Resumed session")
        print("Native /resume: searched the project's sessions and opened a fork")

        pi.send("/resume\r")
        shown = pi.read("write the letter")
        pi.settle()
        assert "└─ plant the roses" in shown, shown
        pi.send("\t")
        assert "~" not in pi.read("paint the fence")
        pi.settle()
        pi.send("re:gard[ae]n$")
        pi.settle()
        pi.send("\x12")
        pi.read("Rename Session")
        pi.send("Garden plan\r")
        pi.read("Garden plan")
        pi.settle()
        assert json.loads(first.read_text().splitlines()[-1])["name"] == "Garden plan"
        pi.settle()
        pi.send("\x04")
        pi.read("Delete session?")
        pi.send("\r")
        pi.read("Session deleted")
        assert not first.exists()
        pi.settle()
        pi.send("\x15fence\r")
        pi.read("Resumed session")
        pi.send("!pwd\r")
        pi.read(str(other))
        print("Native /resume: listed all projects, matched a regex, renamed, deleted, and moved to another project's session")

        outside = write_session(root / "export.jsonl", root / "gone", "outside", "imported words", 6)
        pi.settle()
        pi.send(f"/import {outside}\r")
        pi.read("Replace current session with")
        pi.settle()
        pi.send("\r")
        pi.read("Session cwd does not exist")
        pi.settle()
        pi.send("\r")
        pi.read("Session imported from")
        assert (encoded(other) / "export.jsonl").exists() and outside.exists()
        pi.settle()
        pi.send("/import nowhere.jsonl\r")
        pi.read("Replace current session with")
        pi.settle()
        pi.send("\r")
        pi.read("Failed to import session: File not found")
        pi.close()
        print("Native /import: copied the session, asked about its missing directory, and reported a missing file")

        pi = Pi(root, "--resume")
        pi.read("Resume Session")
        pi.settle()
        pi.send("letter\r")
        pi.read("write the letter")
        pi.settle()
        pi.close()
        pi = Pi(root, "--resume")
        pi.read("Resume Session")
        pi.settle()
        pi.send("\x03")
        pi.read("No session selected")
        assert pi.child.wait(timeout=8) == 0
        os.close(pi.master)
        assert away.exists()
        print("Native --resume: opened the picked session, and exited when none was picked")


if __name__ == "__main__":
    main()
