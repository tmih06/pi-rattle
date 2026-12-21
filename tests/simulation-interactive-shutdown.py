import json
import os
import pathlib
import pty
import select
import signal
import subprocess
import sys
import tempfile
import time


def run(binary, shutdown):
    with tempfile.TemporaryDirectory(prefix="pi-terminal-shutdown-") as directory:
        root = pathlib.Path(directory)
        sessions = root / "sessions"
        sessions.mkdir()
        session = sessions / "2026-01-01T00-00-00-000Z_test-session.jsonl"
        session.write_text(json.dumps({"type": "session", "version": 3, "id": "test-session",
                                       "cwd": directory, "timestamp": "2026-01-01T00:00:00.000Z"}) + "\n")
        (root / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": "http://127.0.0.1:1/v1", "api": "openai-completions",
            "apiKey": "offline-test", "models": [{"id": "demo"}],
        }}}))
        extension = root / "fixture.js"
        extension.write_text('export default pi => pi.on("session_shutdown", () => pi.appendEntry("shutdown", {}));'
                             if shutdown == "lost" else
                             'export default pi => pi.on("session_shutdown", () => { throw new Error("shutdown"); });')
        master, slave = pty.openpty()
        try:
            env = {**os.environ, "TERM": "xterm-256color", "PI_OFFLINE": "1", "NO_COLOR": "1"}
            child = subprocess.Popen([binary, "--agent-dir", directory, "--model", "fixture/demo", "--no-mcp",
                                      "--session-dir", str(sessions), "--session", str(session),
                                      "--extension", str(extension), "--tui-mode", "fullscreen"],
                                     cwd=directory, env=env, stdin=slave, stdout=slave, stderr=slave)
            try:
                transcript = bytearray()
                deadline = time.monotonic() + 8
                sent = False
                while child.poll() is None or select.select([master], [], [], 0)[0]:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(bytes(transcript[-1000:]))
                    if select.select([master], [], [], 0.1)[0]:
                        transcript.extend(os.read(master, 8192))
                    if not sent and b"Press ctrl+o to show full startup help" in transcript:
                        if shutdown == "signal":
                            child.send_signal(signal.SIGTERM)
                        elif shutdown == "lost":
                            os.close(master)
                            master = None
                        else:
                            os.write(master, b"/quit\r")
                        sent = True
                        if shutdown == "lost":
                            if child.wait(timeout=8) != 129:
                                raise RuntimeError(f"Lost terminal exit: {child.returncode}")
                            return {"crashes": json.loads((root / "crashes.json").read_text()),
                                    "entries": [json.loads(line) for line in session.read_text().splitlines()]}
                if not sent or child.returncode != (143 if shutdown == "signal" else 0):
                    raise RuntimeError((child.returncode, bytes(transcript[-1000:])))
                return transcript.decode("utf-8", "replace")
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        finally:
            if master is not None:
                os.close(master)
            os.close(slave)


print(json.dumps(run(sys.argv[1], sys.argv[2])))
