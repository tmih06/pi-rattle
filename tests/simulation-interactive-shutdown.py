import errno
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


# mode: (terminal call, error) that starts failing, as a revoked tty or a dead console does
FAULTS = {
    "read-eio": ("read", errno.EIO),
    "tty-eio": ("tcgetattr", errno.EIO),
    "tty-enotty": ("tcgetattr", errno.ENOTTY),
    "write-epipe": ("write", errno.EPIPE),
    "read-other": ("read", errno.ECONNREFUSED),
}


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
        extension.write_text({
            "signal": 'export default pi => pi.on("session_shutdown", () => { process.stdout.write("session_shutdown ran"); });',
            "quit": 'export default pi => pi.on("session_shutdown", () => { process.stdout.write("session_shutdown ran"); });',
            "hung": 'export default pi => pi.on("session_shutdown", () => { while (true) {} });',
            "signal-lost": 'export default pi => pi.on("session_shutdown", () => { while (true) {} });',
            "twice": 'export default pi => pi.on("session_shutdown", () => { pi.appendEntry("shutdown", {});'
                     ' const end = Date.now() + 1500; while (Date.now() < end); });',
        }.get(shutdown, 'export default pi => pi.on("session_shutdown", () => pi.appendEntry("shutdown", {}));'))
        master, slave = pty.openpty()
        # Only the output's terminal goes away in "lost-output".
        output, screen = pty.openpty() if shutdown == "lost-output" else (master, slave)
        try:
            env = {**os.environ, "TERM": "xterm-256color", "PI_OFFLINE": "1", "NO_COLOR": "1"}
            if shutdown in FAULTS:
                fault = root / "fault.so"
                subprocess.run(["cc", "-shared", "-fPIC", "-o", fault,
                                pathlib.Path(__file__).with_name("simulation-lost-tty.c"), "-ldl"], check=True)
                call, code = FAULTS[shutdown]
                env.update(LD_PRELOAD=str(fault), PI_FAULT_FILE=str(root / "lost"), PI_FAULT_CALL=call,
                           PI_FAULT_ERRNO=str(code))
            child = subprocess.Popen([binary, "--agent-dir", directory, "--model", "fixture/demo", "--no-mcp",
                                      "--session-dir", str(sessions), "--session", str(session),
                                      "--extension", str(extension), "--tui-mode", "fullscreen"],
                                     cwd=directory, env=env, stdin=slave, stdout=screen, stderr=screen)
            try:
                transcript = bytearray()
                deadline = time.monotonic() + 8
                sent = False
                while child.poll() is None or select.select([output], [], [], 0)[0]:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(bytes(transcript[-1000:]))
                    if select.select([output], [], [], 0.1)[0]:
                        transcript.extend(os.read(output, 8192))
                    if not sent and b"Press ctrl+o to show full startup help" in transcript:
                        started = time.monotonic()
                        if shutdown in ("signal", "twice", "signal-lost"):
                            child.send_signal(signal.SIGTERM)
                            if shutdown == "signal-lost":
                                time.sleep(0.4)
                                started = time.monotonic()
                                os.close(master)
                                master = output = None
                        elif shutdown == "lost-output":
                            os.close(output)
                            output = None
                        elif shutdown in FAULTS:
                            (root / "lost").touch()
                            # A key press makes the prompt read and draw.
                            os.write(master, b"a")
                        elif shutdown in ("lost", "hung"):
                            os.close(master)
                            master = output = None
                        else:
                            os.write(master, b"/quit\r")
                        sent = True
                        if shutdown == "twice":
                            # Entries are saved when the handler ends, so allow it time to start.
                            time.sleep(0.4)
                            for _ in range(2):
                                if child.poll() is not None:
                                    raise RuntimeError("Exited before session cleanup ended")
                                child.send_signal(signal.SIGTERM)
                                time.sleep(0.05)
                        elif shutdown not in ("signal", "quit"):
                            crashes = root / "crashes.json"
                            return {"code": child.wait(timeout=8), "seconds": time.monotonic() - started,
                                    "crashes": json.loads(crashes.read_text()) if crashes.exists() else [],
                                    "entries": [json.loads(line) for line in session.read_text().splitlines()]}
                if not sent or child.returncode != (143 if shutdown in ("signal", "twice") else 0):
                    raise RuntimeError((child.returncode, bytes(transcript[-1000:])))
                if shutdown == "twice":
                    return {"code": child.returncode, "seconds": time.monotonic() - started, "crashes": [],
                            "entries": [json.loads(line) for line in session.read_text().splitlines()]}
                return transcript.decode("utf-8", "replace")
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        finally:
            if master is not None:
                os.close(master)
            os.close(slave)
            if shutdown == "lost-output":
                os.close(screen)
                if output is not None:
                    os.close(output)


print(json.dumps(run(sys.argv[1], sys.argv[2])))
