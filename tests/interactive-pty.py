import base64
import difflib
import hashlib
import http.server
import json
import os
import pathlib
import pty
import re
import select
import signal
import shlex
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.parse
import urllib.request


class Provider(http.server.BaseHTTPRequestHandler):
    prompts = []
    contexts = []
    stall_path = None
    stalled = threading.Event()
    disconnected = threading.Event()

    def send_json(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def stall(self):
        self.stalled.set()
        self.connection.settimeout(5)
        if not self.connection.recv(1):
            self.disconnected.set()

    def do_GET(self):
        if self.path == self.stall_path:
            self.stall()
        elif self.path == "/.well-known/oauth-authorization-server":
            origin = f"http://127.0.0.1:{self.server.server_port}"
            self.send_json({"issuer": origin, "authorization_endpoint": f"{origin}/authorize",
                            "token_endpoint": f"{origin}/token"})
        else:
            self.send_error(404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == self.stall_path:
            self.stall()
            return
        if self.path == "/token":
            assert urllib.parse.parse_qs(body.decode())["code"] == ["fixture-code"]
            self.send_json({"access_token": "fixture-token", "token_type": "Bearer"})
            return
        request = json.loads(body)
        if self.path == "/mcp":
            if self.headers.get("Authorization") != "Bearer fixture-token":
                self.send_response(401)
                self.send_header("WWW-Authenticate", "Bearer")
                self.end_headers()
            elif "id" not in request:
                self.send_response(202)
                self.end_headers()
            else:
                results = {"initialize": {"protocolVersion": "2025-06-18", "capabilities": {}},
                           "tools/list": {"tools": []}}
                self.send_json({"jsonrpc": "2.0", "id": request["id"], "result": results[request["method"]]})
            return
        content = request["messages"][-1]["content"]
        if isinstance(content, list):
            content = "".join(block.get("text", "") for block in content)
        self.prompts.append(content)
        self.contexts.append([message["role"] for message in request["messages"] if message["role"] != "system"])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        reply = {"markdown fixture": "**bold** and *italic* fixture reply",
                 "code span fixture": "````a ``` b```` and `a `` b` fixture reply",
                 "heading fixture": "# C#\n## F# ##\n###\n\nHeading fixture reply",
                 "setext fixture": "Primary\n===\n\nSecondary\nheading\n---\n\nSetext fixture reply",
                 "link fixture": "[Pi](https://example.com) fixture reply",
                 "angle link fixture": "<https://example.com/中文，路径> fixture reply",
                 "bare link fixture": "https://example.com/中文.，fixture reply",
                 "email link fixture": "Contact user@example.com or <help@example.net> fixture reply",
                 "table fixture": "| Name | Age |\n| --- | --- |\n| Alice | 30 |\n| Bob | 25 |",
                 "single table fixture": "$$\nx^2\n\nValue\n| --- |\n1",
                 "strike fixture": "Use ~~strikethrough~~ here and ~single tildes~ literally",
                 "escaped strike fixture": r"~~escaped \~~ sign~~ and ~~~word~~~ fixture reply",
                 "fence fixture": "```\npartial fence body\n``",
                 "comment fixture": "<!--\nhidden block\n-->\nShown <!-- hidden inline --> text",
                 "blockquote fixture": "> Quoted fixture reply",
                 "nested quote fixture": "> > > Nested quote fixture reply"}.get(content, "fixture reply")
        events = [({"role": "assistant", "content": reply}, None), ({}, "stop")]
        if content in ("read fixture", "read invalid range"):
            args = {"path": "fixture.txt", "offset": 2, "limit": 2} if content == "read fixture" else {
                "path": "fixture.txt", "offset": 20}
            call = {"index": 0, "id": "read-fixture", "type": "function",
                    "function": {"name": "read", "arguments": json.dumps(args)}}
            events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
        if content == "write fixture":
            args = {"path": "write-fixture.txt", "content": "\n".join(f"written line {i}" for i in range(1, 13))}
            call = {"index": 0, "id": "write-fixture", "type": "function",
                    "function": {"name": "write", "arguments": json.dumps(args)}}
            events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
        if content in ("ls fixture", "find fixture", "grep fixture"):
            name = content.split()[0]
            args = {"path": "search-fixture"}
            if name == "find":
                args["pattern"] = "note01.txt"
            if name == "grep":
                args.update(pattern="needle", glob="note01.txt")
            call = {"index": 0, "id": f"{name}-fixture", "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)}}
            events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
        if content == "bash fixture":
            args = {"command": "printf '%s\u005cn' shell-output-{1..8}", "timeout": 5}
            call = {"index": 0, "id": "bash-fixture", "type": "function",
                    "function": {"name": "bash", "arguments": json.dumps(args)}}
            events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
        if content in ("edit fixture", "edit missing text"):
            old = "old" if content == "edit fixture" else "missing"
            args = {"path": "edit-fixture.txt", "edits": [{"oldText": old, "newText": "new"}]}
            call = {"index": 0, "id": "edit-fixture", "type": "function",
                    "function": {"name": "edit", "arguments": json.dumps(args)}}
            events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
        for delta, reason in events:
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1,
                     "model": request["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        if request.get("stream_options", {}).get("include_usage"):
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1,
                     "model": request["model"], "choices": [],
                     "usage": {"prompt_tokens": 22, "completion_tokens": 3, "total_tokens": 25}}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *args):
        pass


def run(command, cwd, env, mode, exit_signal=None, login=False, script=None,
        verify_redraw=False, editor_keys=False, kitty=False, rows=28, quit_command=False,
        session=None, shutdown_extension=None, tools=None, cell_size_report=None, status_reply=None, columns=100,
        capture_shutdown=False):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (rows, columns))
    original = termios.tcgetattr(slave)
    session_args = ["--no-session"] if session is None else ["--session", str(session)]
    extensions = ["--no-extensions"] if shutdown_extension is None else ["--extension", str(shutdown_extension)]
    child = subprocess.Popen([*command, "--model", "fixture/demo", *session_args, *extensions,
                              "--tui-mode", mode, *([] if login else ["--no-mcp"]),
                              *(["--tools", tools] if tools else [])],
                             stdin=slave, stdout=slave, stderr=slave,
                             cwd=cwd, env=env)
    output = bytearray()

    def read_until(marker, start=0):
        deadline = time.monotonic() + 10
        while marker not in output[start:]:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
                raise AssertionError(f"Missing {marker!r}: {output[-800:]!r}")
            output.extend(os.read(master, 8192))

    def idle_frame():
        deadline = time.monotonic() + 5
        while select.select([master], [], [], 0.25)[0]:
            assert time.monotonic() < deadline, "Terminal never settled"
            output.extend(os.read(master, 8192))
        assert output.rfind(b"\x1b[?2026l") > output.rfind(b"\x1b[?2026h"), output[-800:]
        return bytes(output)

    try:
        read_until(b"\x1b[?2004h")
        if login:
            os.write(master, b"/mcp login issues\r")
            if Provider.stall_path != "/.well-known/oauth-authorization-server":
                read_until(b"/authorize?")
                start = output.rfind(b"\x1b[?2026h")
                read_until(b"\x1b[?2026l", output.index(b"/authorize?"))
                frame = bytes(output[start:]).split(b"\x1b[?2026l", 1)[0]
                plain = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r\n", b"", frame)
                authorization = plain[plain.index(b"http://"):].decode()
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(authorization).query)
                redirect = query["redirect_uri"][0] + "?" + urllib.parse.urlencode({
                    "code": "fixture-code", "state": query["state"][0],
                })
                with urllib.request.urlopen(redirect, timeout=5) as response:
                    assert response.status == 200
            if exit_signal is None:
                read_until(b'Signed in to MCP server "issues" (0 tools).')
                os.write(master, b"\x04")
            else:
                assert Provider.stalled.wait(5), output
                child.send_signal(exit_signal)
                assert Provider.disconnected.wait(3), output
        elif exit_signal is not None:
            child.send_signal(exit_signal)
        elif script is not None:
            read_until(b"Press ctrl+o to show full startup help")
            if status_reply is not None:
                read_until(b"\x1b]7501;?\x1b\\")
                os.write(master, status_reply)
            if cell_size_report is not None:
                read_until(b"\x1b[16t")
                os.write(master, cell_size_report)
            idle_frame()
            frames = [bytes(output)] if not script else []
            for keys in script:
                keys, marker = keys if isinstance(keys, tuple) else (keys, b"fixture reply")
                start = len(output)
                if callable(keys):
                    keys = keys()
                if isinstance(keys, bytes):
                    os.write(master, keys)
                else:
                    first, delay, rest = keys
                    os.write(master, first)
                    time.sleep(delay)
                    os.write(master, rest)
                read_until(marker, start)
                frames.append(idle_frame())
            if quit_command:
                os.write(master, b"/quit\r")
            else:
                child.send_signal(signal.SIGTERM)
            read_until(b"\x1b[?2004l")
            deadline = time.monotonic() + 10
            while child.poll() is None and time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    output.extend(os.read(master, 8192))
            status = child.wait(timeout=10)
            if quit_command:
                assert status == 0, output
                if mode == "fullscreen":
                    read_until(b"\x1b[?1049l")
            if capture_shutdown:
                while select.select([master], [], [], 0)[0]:
                    output.extend(os.read(master, 8192))
            assert termios.tcgetattr(slave) == original, "Raw mode was not restored"
            return (frames, bytes(output), child.pid) if capture_shutdown else frames
        else:
            if kitty:
                read_until(b"\x1b[>7u\x1b[?u")
                start = len(output)
                os.write(master, b"\x1b[?7uheo\x1b[1;1D\x1b[120;1:3u\x1b[108u\x1b[108;1:2u\x1b[13u")
                read_until(b"fixture reply", start)
                start = len(output)
                os.write(master, b"two\x1b[13;2ulines\x1b[13u")
                read_until(b"fixture reply", start)
                os.write(master, b"\x1b[100;5u")
            elif editor_keys:
                start = len(output)
                os.write(master, b"heo\x1b[Dll\r")
                read_until(b"fixture reply", start)
                start = len(output)
                os.write(master, b"abc\x01\x0b\x19\x1f\x1f\x05\nworld\r")
                read_until(b"fixture reply", start)
                start = len(output)
                os.write(master, b"one\ntwo\x1b[AX\x1b[1;1BY\r")
                read_until(b"fixture reply", start)
                os.write(master, b"\x04")
            elif verify_redraw:
                read_until(b"\x1b[?2026l")
                read_until("─".encode() * 100)
                start = len(output)
                os.write(master, b"hexx\x7f\x7fllo")
                read_until(b"hello", start)
                read_until(b"\x1b[?2026l", output.index(b"hello", start))
                edit = output[start:]
                assert b"\x1b[2K" in edit and b"\x1b[2J" not in edit and b"v1.10.0" not in edit and "─".encode() not in edit, edit
                termios.tcsetwinsize(slave, (25, 80))
                start = len(output)
                read_until(b"\x1b[2J", start)
                read_until(b"hello", start)
                read_until(b"\x1b[?2026l", output.index(b"hello", start))
                assert b"v1.10.0" in output[start:], output[start:]
                start = len(output)
                os.write(master, b"\r")
            else:
                start = len(output)
                os.write(master, b"hexx\x7f\x7fllo\r")
            if not editor_keys and not kitty:
                read_until(b"fixture reply", start)
                first_end = len(output)
                os.write(master, b"\x1b[200~two\nlines\x1b[201~\r")
                read_until(b"fixture reply", first_end)
                os.write(master, b"\x04")
        read_until(b"\x1b[?2004l")
        assert child.wait(timeout=10) == (128 + exit_signal if exit_signal is not None else 0), output
        assert termios.tcgetattr(slave) == original, "Raw mode was not restored"
        if mode == "fullscreen":
            read_until(b"\x1b[?1049l")
            assert b"\x1b[?1049h" in output, output
        if kitty:
            assert output.count(b"\x1b[<u") == 1
            assert output.index(b"\x1b[<u") < output.index(b"\x1b[?1049l")
        if shutdown_extension is not None:
            while select.select([master], [], [], 0)[0]:
                output.extend(os.read(master, 8192))
        return bytes(output)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(master)
        os.close(slave)


root = pathlib.Path(__file__).resolve().parents[1]
candidate = pathlib.Path(os.environ.get("PI_CANDIDATE", root / "build/pi")).resolve()


def rendered_screen(transcript, pi_root, rows=28):
    return subprocess.check_output(
        ["node", "-e", """
const { Terminal } = require(require.resolve("@xterm/headless", {paths: [process.argv[1]]}));
const terminal = new Terminal({cols: 100, rows: Number(process.argv[2]), allowProposedApi: true});
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => terminal.write(Buffer.concat(chunks), () => {
    const buffer = terminal.buffer.active;
    const cell = buffer.getNullCell();
    const rows = [];
    for (let row = 0; row < terminal.rows; row++) {
        const line = buffer.getLine(buffer.viewportY + row);
        const styles = [];
        let previous = "";
        for (let col = 0; col < terminal.cols; col++) {
            const c = line?.getCell(col, cell);
            const color = (mode, value) => mode === 0 ? "default" : `${mode}:${value.toString(16)}`;
            const style = c && [
                c.isFgDefault() ? "default" : color(c.isFgRGB() ? 2 : 1, c.getFgColor()),
                c.isBgDefault() ? "default" : color(c.isBgRGB() ? 2 : 1, c.getBgColor()),
                c.isBold() ? "bold" : "",
                c.isDim() ? "dim" : "",
                c.isItalic() ? "italic" : "",
                c.isUnderline() ? `underline=${c.getUnderlineStyle()}` : "",
                c.isUnderline() ? `underline-color=${color(c.getUnderlineColorMode(), c.getUnderlineColor())}` : "",
                c.isBlink() ? "blink" : "",
                c.isInverse() ? "inverse" : "",
                c.isInvisible() ? "invisible" : "",
                c.isStrikethrough() ? "strikethrough" : "",
                c.isOverline() ? "overline" : "",
            ].filter(Boolean).join(" ");
            if (style !== previous) {
                if (col !== 0 || style !== "default default") styles.push(`${col + 1}:${style}`);
                previous = style;
            }
        }
        const text = line?.translateToString(true) ?? "";
        rows.push(styles.length ? `${JSON.stringify(text)} [${styles.join("; ")}]` : text);
    }
    console.log(rows.join("\\n"));
    terminal.dispose();
}));
""", str(pi_root / "packages/tui"), str(rows)], input=transcript, text=False,
    ).decode().splitlines(keepends=True)


def export_snapshot(path):
    header, *entries = [json.loads(line) for line in path.read_text().splitlines()]
    previous = None
    messages = []
    for entry in entries:
        assert entry["parentId"] == previous, entry
        previous = entry["id"]
        if entry["type"] == "message":
            message = entry["message"]
            if message["role"] == "system":
                continue
            content = message["content"]
            if isinstance(content, list):
                content = "".join(block.get("text", "") for block in content)
            messages.append((message["role"], content))
    assert messages == [("user", "hello"), ("assistant", "fixture reply")], messages
    return header["type"], header["version"], header["cwd"], messages


def verify_styled_snapshot(pi_root):
    plain = rendered_screen(b"fixture ", pi_root)
    styled = rendered_screen(b"\x1b[1;38;2;18;52;86mfixture\x1b[0;48;5;42m ", pi_root)
    equivalent = rendered_screen(b"\x1b[1m\x1b[38;2;18;52;86mfixture\x1b[0m\x1b[48;5;42m ", pi_root)
    assert plain != styled and styled == equivalent, styled[0]
    assert "1:2:123456 default bold" in styled[0], styled[0]
    assert "8:default 1:2a" in styled[0], styled[0]
    print("PTY styled snapshot: RGB foreground, bold, and background on a blank cell distinguished")


def verify_exit_restore(directory):
    fixture = pathlib.Path(directory, "terminal-exit")
    subprocess.run([*shlex.split(os.environ.get("CC", "cc")), "-std=c11", "-Wall", "-Wextra", "-Werror",
                    str(root / "native/terminal.c"), str(root / "tests/terminal-exit.c"), "-o", fixture],
                   check=True)
    for mode in ("exit", "stop"):
        master, slave = pty.openpty()
        try:
            original = termios.tcgetattr(slave)
            subprocess.run([fixture, mode], stdin=slave, stdout=slave, check=True, timeout=10)
            assert termios.tcgetattr(slave) == original
            output = os.read(master, 4096)
            for sequence in (b"\x1b[<u", b"\x1b[?2004l", b"\x1b[?1049l", b"\x1b[?25h"):
                assert output.count(sequence) == 1, (mode, sequence, output)
            assert output.index(b"\x1b[<u") < output.index(b"\x1b[?1049l"), output
            assert output.endswith(b"\x1b[?1049l\x1b[?25h"), output
        finally:
            os.close(master)
            os.close(slave)
    print("Native terminal exit: raw mode, Kitty, bracketed paste, alternate screen and cursor restored once")


def verify_program_resume(directory, env, upstream):
    session = pathlib.Path(directory, "resume-report.jsonl")
    header = {"type": "session", "version": 3, "id": "resume-report",
              "cwd": directory, "timestamp": "2026-01-01T00:00:00.000Z"}
    token = "dummy-resume-protocol-fixture"
    reports = rb"\x1b\]7577;(pid=\d+:time=\d+:[^\x1b]*):mac=([0-9a-f]{64})\x1b\\"
    for launch in (["node", str(upstream)], [str(candidate)]):
        for quit_command in (True, False):
            session.write_text(json.dumps(header) + "\n")
            _, output, pid = run(launch, directory, {**env, "OSC7577_TOKEN": token},
                                 "regular", script=[(b'!test -z "$OSC7577_TOKEN" && echo resume-token-r""emoved\r',
                                                     b"resume-token-removed")],
                                 session=session, quit_command=quit_command, capture_shutdown=True)
            messages = []
            for body, mac in re.findall(reports, output):
                assert mac.decode() == hashlib.sha256(body + b":" + token.encode()).hexdigest()
                origin, timestamp, body = body.decode().split(":", 2)
                assert origin == f"pid={pid}" and abs(int(timestamp.removeprefix("time=")) - time.time()) <= 30
                messages.append(body)
            argv = ["pi", "--agent-dir", env["PI_CODING_AGENT_DIR"], "--session", str(session),
                    "--no-extensions", "--no-mcp"]
            encode = lambda value: base64.b64encode(value.encode()).decode()
            report = "argv=" + ",".join(map(encode, argv)) + ":cwd=" + encode(directory)
            assert messages == ([report, "clear=1"] if quit_command else [report]), (launch, messages)
    print("Interactive PTY differential: program resume report, subprocess token removal and clear-on-quit matched")


def verify_logout(directory, env, upstream, pi_root):
    auth = pathlib.Path(env["PI_CODING_AGENT_DIR"], "auth.json")
    stored = {"other": {"type": "api_key", "key": "fixture-other"},
              "fixture": {"type": "api_key", "key": "fixture-stored"}}
    for mode in ("regular", "fullscreen"):
        captures = []
        for launch in (["node", str(upstream)], [str(candidate)]):
            auth.write_text(json.dumps(stored))
            frames = run(launch, directory, env, mode, script=[
                (b"/logout\r", b"Select provider to logout:"),
                (b"somenonexistent", b"No matching providers"),
                (b"\x1b", b"\x1b[?2026l"),
                (b"/logout\r", b"Select provider to logout:"),
                (b"\r", b"Removed stored API key for fixture."),
                (b"/logout\r", b"Select provider to logout:"),
                (b"\r", b"Removed stored API key for other."),
                (b"/logout\r", b"No stored credentials to remove."),
                b"hello\r",
            ], quit_command=True)
            assert json.loads(auth.read_text()) == {}, launch
            captures.append([rendered_screen(frame, pi_root) for frame in frames])
        for index, (expected, actual) in enumerate(zip(*captures, strict=True), 1):
            assert expected == actual, "".join(difflib.unified_diff(
                expected, actual, fromfile=f"Pinned Pi {mode} frame {index}", tofile="Native Rattle"))
        print(f"Interactive PTY differential: logout selector and credential removal matched in {mode} mode")
    auth.unlink()


def verify_reload(directory, env, upstream, pi_root):
    agent = pathlib.Path(env["PI_CODING_AGENT_DIR"])
    settings = agent / "settings.json"
    original = settings.read_bytes() if settings.exists() else None
    settings.write_text(json.dumps({**json.loads(original or "{}"), "quietStartup": "header"}))
    prompts = agent / "prompts"
    prompts.mkdir()
    template = prompts / "reload-fixture.md"
    updated = b"reloaded fixture prompt"
    status = b"Reloaded keybindings, extensions, skills, prompts, themes, and context files"

    def update_template():
        template.write_bytes(updated)
        return b"/reload\r"

    for mode in ("regular", "fullscreen"):
        captures = []
        for launch in (["node", str(upstream)], [str(candidate)]):
            template.write_text("original fixture prompt\n")
            start = len(Provider.prompts)
            frames = run(launch, directory, env, mode, script=[
                (update_template, status),
                b"/reload-fixture\r",
            ], quit_command=True)
            assert Provider.prompts[start:] == [updated.decode()], (launch, Provider.prompts[start:])
            captures.append([rendered_screen(frame, pi_root) for frame in frames])
        for index, (expected, actual) in enumerate(zip(*captures, strict=True), 1):
            assert expected == actual, "\n".join(difflib.unified_diff(
                expected, actual, fromfile=f"Pinned Pi {mode} frame {index}", tofile="Native Rattle"))
        print(f"Interactive PTY differential: reload command and edited template matched in {mode} mode")
    template.unlink()
    prompts.rmdir()
    if original is None:
        settings.unlink()
    else:
        settings.write_bytes(original)


def verify_fullscreen_exit_output(directory, env, upstream):
    settings = pathlib.Path(env["PI_CODING_AGENT_DIR"], "settings.json")
    original = settings.read_bytes() if settings.exists() else None
    markers = [b"fullscreen exit first", b"fullscreen exit last"]
    try:
        for mode in (None, "resume-hint"):
            config = json.loads(original or "{}")
            if mode:
                config["fullscreenExitOutput"] = mode
            else:
                config.pop("fullscreenExitOutput", None)
            settings.write_text(json.dumps(config))
            for launch in (["node", str(upstream)], [str(candidate)]):
                _, output, _ = run(launch, directory, env, "fullscreen",
                                   script=[marker + b"\r" for marker in markers],
                                   quit_command=True, capture_shutdown=True)
                restored = output.index(b"\x1b[?1049l")
                assert 0 <= output.index(b"\x1b[<u") < restored, (launch, output[-1500:])
                after = output[restored:]
                if mode:
                    assert not any(marker in after for marker in markers), (launch, after)
                else:
                    assert 0 <= after.index(markers[0]) < after.index(markers[1]), (launch, after)
            print(f"Interactive PTY differential: fullscreen {mode or 'transcript'} exit output matched")
    finally:
        if original is None:
            settings.unlink()
        else:
            settings.write_bytes(original)


def verify_terminal_progress(directory, env, upstream):
    settings = pathlib.Path(env["PI_CODING_AGENT_DIR"], "settings.json")
    original = settings.read_bytes() if settings.exists() else None
    active, clear = b"\x1b]9;4;3\x07", b"\x1b]9;4;0\x07"
    try:
        settings.write_text(json.dumps({**json.loads(original or "{}"), "terminal": {
            **json.loads(original or "{}").get("terminal", {}), "showTerminalProgress": True,
        }}))
        for mode in ("regular", "fullscreen"):
            for launch in (["node", str(upstream)], [str(candidate)]):
                frames, output, _ = run(launch, directory, env, mode, script=[b"hello\r"],
                                        quit_command=True, capture_shutdown=True)
                assert active in frames[0], (launch, mode, frames[0][-800:])
                assert output.count(clear) == 2, (launch, mode, output[-800:])
                assert output.index(active) < output.index(clear), (launch, mode)
            print(f"Interactive PTY differential: terminal progress and clear matched in {mode} mode")
    finally:
        if original is None:
            settings.unlink()
        else:
            settings.write_bytes(original)


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with tempfile.TemporaryDirectory(prefix="interactive-pty-", dir=root / "build") as directory:
        verify_exit_restore(directory)
        agent = pathlib.Path(directory, "agent")
        agent.mkdir()
        env = {**os.environ, "TERM": "xterm-256color", "NO_COLOR": "1", "PI_OFFLINE": "1",
               "PI_CODING_AGENT_DIR": str(agent)}
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
            "apiKey": "fixture-key", "models": [{"id": "demo"}],
        }}}))
        screen = run([str(candidate)], directory, env, "regular")
        assert Provider.prompts == ["hello", "two\nlines"], Provider.prompts
        for line in [b" hello", b" two", b" lines", b" fixture reply"]:
            assert line.ljust(100) + b"\x1b[0m" in screen, screen
        print("Native transcript: padded user and assistant messages, including multiline prompts")
        assert directory.encode().removeprefix(os.fsencode(pathlib.Path.home())) in screen, screen
        assert "↑44 ↓6 ".encode() in screen and b" (auto)" in screen and b" demo\x1b[0m" in screen, screen
        print("Native footer: working directory, context usage, and selected model displayed")
        screen = run([str(candidate)], directory, env, "fullscreen", signal.SIGTERM)
        assert b"ctrl+o to show full startup help and loaded resources" in screen, screen
        print("Native interactive PTY: edited and pasted prompts reached the mock provider; raw mode restored on EOF key and SIGTERM")
        screen, = run([str(candidate)], directory, {**env, "COLUMNS": "123", "LINES": "4"},
                      "regular", script=[(b"dimension fixture\r", b"fixture reply")], rows=0, columns=0)
        assert b" dimension fixture".ljust(123) + b"\x1b[0m" in screen, screen
        assert b"/128k (auto)" not in screen, screen
        print("Native terminal dimensions: COLUMNS and LINES used when the PTY reports zero")
        start = len(Provider.prompts)
        run([str(candidate)], directory, env, "regular", script=[
            (b"\x1b]4;1;rgb:eaea/6c", b""), b"6c/6d6d\x07color fixture\r",
        ])
        assert Provider.prompts[start:] == ["color fixture"], Provider.prompts[start:]
        print("Native terminal color replies: delayed OSC fragments did not reach the editor")
        start = len(Provider.prompts)
        run([str(candidate)], directory, env, "regular", script=[
            (b"ab\x1b]4;1;rgb:eaea/6c\x1b", b""), b"[Dx\x1b]11;rgb:0000\x18y\x1b]11;rgb:0000\x1az\r",
        ])
        assert Provider.prompts[start:] == ["axyzb"], Provider.prompts[start:]
        print("Native terminal color replies: cancel bytes and a new escape preserved editor input")
        shutdown_extension = pathlib.Path(directory, "shutdown.js")
        shutdown_extension.write_text('export default pi => pi.on("session_shutdown", () => { throw new Error("shutdown-order-marker"); });')
        shutdown_session = pathlib.Path(directory, "shutdown session.jsonl")
        shutdown_session.write_text(json.dumps({"type": "session", "version": 3, "id": "shutdown-fixture",
                                                "cwd": directory, "timestamp": "2026-01-01T00:00:00.000Z"}) + "\n")
        quit_output = run([str(candidate)], directory, env, "fullscreen",
                          session=shutdown_session, shutdown_extension=shutdown_extension)
        marker = b"Extension error: Extension event handler failed"
        assert quit_output.index(b"\x1b[?1049l") < quit_output.index(marker), quit_output
        assert b"To resume this session:" in quit_output and b"--session '" in quit_output, quit_output
        signal_output = run([str(candidate)], directory, env, "fullscreen", signal.SIGTERM,
                            session=shutdown_session, shutdown_extension=shutdown_extension)
        assert signal_output.index(marker) < signal_output.index(b"\x1b[?1049l"), signal_output
        assert b"To resume this session:" not in signal_output, signal_output
        print("Native interactive shutdown: terminal restoration precedes quit hooks and follows signal hooks; persisted resume hint only on quit")
        lost = json.loads(subprocess.check_output([sys.executable, str(root / "tests/simulation-interactive-shutdown.py"),
                                                  str(candidate), "lost"]))
        assert [crash["kind"] for crash in lost["crashes"]] == ["terminal_lost"], lost
        assert len([entry for entry in lost["entries"] if entry.get("customType") == "shutdown"]) == 1, lost
        print("Native terminal loss: exits 129, records incident, and dispatches shutdown once")
        for quiet in [True, "header"]:
            (agent / "settings.json").write_text(json.dumps({"quietStartup": quiet}))
            screen = run([str(candidate)], directory, env, "regular", signal.SIGTERM)
            assert (b"Press ctrl+o to show full startup help." in screen) == (quiet == "header"), screen
            assert b"and loaded resources" not in screen, screen
        (agent / "settings.json").unlink()
        print("Native startup header: default header displayed; quietStartup hides the header or its details")
        start = len(Provider.prompts)
        run([str(candidate)], directory, env, "fullscreen", verify_redraw=True)
        assert Provider.prompts[start:] == ["hello", "two\nlines"], Provider.prompts[start:]
        print("Native fullscreen TUI: editor updates redraw only the changed row; resize redraws the visible frame")
        start = len(Provider.prompts)
        run([str(candidate)], directory, env, "fullscreen", editor_keys=True)
        assert Provider.prompts[start:] == ["hello", "abc\nworld", "oneX\ntwoY"], Provider.prompts[start:]
        print("Native editor: cursor insertion, line kill/yank, undo, and multiline cursor edits reached the mock provider")
        start = len(Provider.prompts)
        run([str(candidate)], directory, env, "fullscreen", kitty=True)
        assert Provider.prompts[start:] == ["hello", "two\nlines"], Provider.prompts[start:]
        print("Native Kitty keyboard: press/repeat and Shift+Enter reached the editor, release was ignored, and protocol was popped on exit")
        start = len(Provider.prompts)
        screen = run([str(candidate)], directory, env, "regular", rows=4)
        assert Provider.prompts[start:] == ["hello", "two\nlines"], Provider.prompts[start:]
        assert b"\x1b[?1049h" not in screen and b"\x1b[2J" not in screen, screen
        assert b"\x1b[2K" in screen, screen
        print("Native regular TUI: appended and edited in a four-row terminal without clearing or switching screens")
        (agent / "mcp.json").write_text(json.dumps({"mcpServers": {"issues": {
            "url": f"http://127.0.0.1:{server.server_port}/mcp", "exposure": "direct",
            "oauth": {"clientId": "fixture-client"},
        }}}))
        opener = pathlib.Path(directory, "xdg-open")
        opener.write_text("#!/bin/sh\nexit 0\n")
        opener.chmod(0o700)
        env["PATH"] = f"{directory}:{env['PATH']}"
        for path in ["/.well-known/oauth-authorization-server", "/token"]:
            Provider.stall_path = path
            Provider.stalled.clear()
            Provider.disconnected.clear()
            output = run([str(candidate)], directory, env, "regular", signal.SIGTERM, login=True)
            assert b"Sign-in to MCP server" not in output, output
            assert not (agent / "mcp-auth.json").exists()
        Provider.stall_path = None
        run([str(candidate)], directory, env, "regular", login=True)
        saved = json.loads((agent / "mcp-auth.json").read_text())
        assert next(iter(saved.values()))["tokens"]["access_token"] == "fixture-token"
        print("Native interactive MCP: browser callback persisted credentials; SIGTERM cancelled discovery and token exchange")
        if os.environ.get("PI_PTY_DIFFERENTIAL") == "1":
            pi_root = pathlib.Path(os.environ.get("PI_ROOT", root.parent / "pi")).resolve()
            upstream = pi_root / "packages/coding-agent/dist/cli.js"
            revision = subprocess.check_output(["git", "-C", pi_root, "rev-parse", "HEAD"], text=True).strip()
            assert revision == "0d3807b86c1c1a1f2fd97c91e79192ce8fe3a327", revision
            verify_styled_snapshot(pi_root)
            verify_fullscreen_exit_output(directory, env, upstream)
            verify_program_resume(directory, env, upstream)
            query = b"\x1b]7501;?\x1b\\"
            da = b"\x1b[?62;4;52c"
            statuses = [b"state=idle:app=pi", b"state=working:app=pi", b"state=done:app=pi",
                        b"state=working:app=pi", b"state=done:app=pi"]
            for override, reply, expected in [(None, query + da, statuses), (None, da + query, []),
                                               ("1", None, statuses), ("0", None, [])]:
                status_env = {key: value for key, value in env.items() if key != "PI_PROGRAM_STATUS"}
                if override is not None:
                    status_env["PI_PROGRAM_STATUS"] = override
                for launch in (["node", str(upstream)], [str(candidate)]):
                    frames = run(launch, directory, status_env, "regular", status_reply=reply,
                                 script=[b"hello\r", b"again\r"], quit_command=True)
                    output = frames[-1]
                    actual = re.findall(rb"\x1b\]7501;(state=[^\x1b]*)\x1b\\", output)
                    assert actual == expected, (launch, override, reply, actual)
                    assert (query in output) == (override is None), (launch, override, output[:300])
            print("Interactive PTY differential: program status negotiation and lifecycle matched")
            for launch in (["node", str(upstream)], [str(candidate)]):
                for reply, uses_fallback in [(b"\x1b[?7u" + da, False), (b"\x1b[?0u" + da, True), (da, True)]:
                    start = len(Provider.prompts)
                    line_break = b"\x1b[27;2;13~" if uses_fallback else b"\x1b[13;2u"
                    _, output, _ = run(launch, directory, env, "regular", status_reply=reply,
                                       script=[b"two" + line_break + b"lines\r"],
                                       quit_command=True, capture_shutdown=True)
                    assert Provider.prompts[start:] == ["two\nlines"], (launch, reply, Provider.prompts[start:])
                    assert output.count(b"\x1b[>4;2m") == uses_fallback, (launch, reply, output[-500:])
                    assert output.count(b"\x1b[>4;0m") == uses_fallback, (launch, reply, output[-500:])
            print("Interactive PTY differential: Kitty and modifyOtherKeys negotiation, Shift+Enter and cleanup matched")
            verify_terminal_progress(directory, env, upstream)
            escape_env = {**env, "PI_TUI_ESC_TIMEOUT": "400"}
            for launch in (["node", str(upstream)], [str(candidate)]):
                start = len(Provider.prompts)
                run(launch, directory, escape_env, "regular", script=[
                    ((b"world\x1b", 0.18, b"bhello \r"), b"fixture reply")
                ], quit_command=True)
                assert Provider.prompts[start:] == ["hello world"], (launch, Provider.prompts[start:])
            print("Interactive PTY differential: configured Escape timeout preserved a fragmented Alt+Left equivalent")
            env.pop("NO_COLOR", None)
            env["COLORTERM"] = "truecolor"
            env["PI_PACKAGE_DIR"] = str(upstream.parent.parent)
            verify_logout(directory, env, upstream, pi_root)
            verify_reload(directory, env, upstream, pi_root)
            failures = []
            wrapped_prompt = "one two three four five six seven eight nine ten " * 3 + "done"
            scrolling_prompt = "\n".join(f"editor row {index}" for index in range(10))
            pathlib.Path(directory, "fixture.txt").write_text("unselected line\nread fixture output\nlast line")
            search_fixture = pathlib.Path(directory, "search-fixture")
            search_fixture.mkdir()
            for i in range(1, 22):
                (search_fixture / f"note{i:02}.txt").write_text("needle\n" if i == 1 else "hay\n")
            changelog_package = pathlib.Path(directory, "changelog-package")
            changelog_package.mkdir()
            (changelog_package / "package.json").write_text(json.dumps({"version": "1.10.0"}))
            (changelog_package / "CHANGELOG.md").write_text(
                "# Changelog\n\n## Unreleased\n\nNot yet released.\n\n"
                "## [1.2.0]\n\nNewer entry with [guide](docs/guide.md#intro).\n\n"
                "## 1.1.0\n\nOlder entry with [examples](examples/).\n")
            scenarios = [
                ("slash command autocomplete", [(b"/changelog", b"Show changelog entries"),
                 (b"\t", b"/changelog "), (b"\r", b"What's New")], []),
                ("assistant Markdown table", [(b"table fixture\r", "└".encode())], ["table fixture"]),
                ("assistant Markdown pipe-free table", [(b"single table fixture\r", "└".encode())], ["single table fixture"]),
                ("assistant Markdown strikethrough", [(b"strike fixture\r", b"literally")], ["strike fixture"]),
                ("assistant Markdown escaped strikethrough", [b"escaped strike fixture\r"], ["escaped strike fixture"]),
                ("assistant Markdown partial fence", [(b"fence fixture\r", b"partial fence body")], ["fence fixture"]),
                ("assistant Markdown HTML comments", [(b"comment fixture\r", b"Shown text")], ["comment fixture"]),
                ("hotkeys command", [(b"/hotkeys\r", b"Run bash command (excluded from context)")], []),
                ("backspace and multiline paste", [b"hexx\x7f\x7fllo\r", b"\x1b[200~two\nlines\x1b[201~\r"],
                 ["hello", "two\nlines"]),
                ("fragmented tmux paste", [((b"prefix \x1b[200~line1\x1b[106;5uline2\r\n\t\x1b[20", 0.18,
                                             "1~界\r".encode()), b"fixture reply")],
                 ["prefix line1\nline2\n    界"]),
                ("cursor insertion and multibyte backspace", [b"heo\x1b[Dll\r", "caféx\x7f\x7fé\r".encode()],
                 ["hello", "café"]),
                ("kill and yank", [b"replace\x01\x0b\x19\r"], ["replace"]),
                ("grapheme movement and deletion", ["e\u0301👨‍👩‍👧‍👦🇻🇳\x7f\x1b[D\x7f\x1b[3~hello\r".encode()],
                 ["hello"]),
                ("prompt history", [b"hello\r", b"\x1b[A\r"], ["hello", "hello"]),
                ("Kitty keypad editing", [b"\x1b[57400u\x1b[57415u\x1b[57401u\x1b[57423u"
                    b"\x1b[57418u\x1b[57426u\x1b[57424u\x1b[57417u\x1b[57413u\x1b[57414u"], ["1+2"]),
                ("Kitty printable echo", [((b"\x1b[224u", 0.18, "à\x1b[97ub\x1b[64;3u@\r".encode()),
                                           b"fixture reply")], ["àab@"]),
                ("configured prompt history", [
                    b"older prompt\r", b"\x1b[200~newer\nmultiline prompt\x1b[201~\r",
                    (b"draft\x1b[D\x1b[D\x10", b"multiline prompt"),
                    (b"\x10", b"lder prompt"), (b"\x1b[110;5u", b"multiline prompt"),
                    (b"\x0e", b"dra"), b"X\r",
                ], ["older prompt", "newer\nmultiline prompt", "draXft"]),
                ("character jumps", [b"hllo\x01\x1dle\r", b"wold\x1b\x1dlr\r"], ["hello", "world"]),
                ("backslash enter and jump cancellation",
                 [b"two\\\rlines\r", b"hello\x01\x1d\x1dO\r"], ["two\nlines", "Ohello"]),
                ("word-wrapped user message", [b"\x1b[200~" + wrapped_prompt.encode() + b"\x1b[201~\r"],
                 [wrapped_prompt]),
                ("editor scroll indicators", [(b"\x1b[200~" + scrolling_prompt.encode() + b"\x1b[201~", "↑ 2 more".encode()),
                 (b"\x1b[A" * 8, "↓ 1 more".encode()), b"\r"], [scrolling_prompt]),
                ("editor paging", [(b"\x1b[200~" + scrolling_prompt.encode() + b"\x1b[201~", "↑ 2 more".encode()),
                 (b"\x1b[5;5~X", b"editor row 1X"), (b"\x1b[57422;5uY", b"editor row 9Y"), b"\r"],
                 [scrolling_prompt.replace("row 1", "row 1X").replace("row 9", "row 9Y")]),
                ("assistant Markdown", [b"markdown fixture\r"], ["markdown fixture"]),
                ("assistant Markdown code spans", [b"code span fixture\r"], ["code span fixture"]),
                ("assistant Markdown heading hashes", [(b"heading fixture\r", b"Heading fixture reply")], ["heading fixture"]),
                ("assistant Markdown Setext headings", [b"setext fixture\r"], ["setext fixture"]),
                ("assistant Markdown blockquote", [b"blockquote fixture\r"], ["blockquote fixture"]),
                ("assistant Markdown nested blockquote", [b"nested quote fixture\r"], ["nested quote fixture"]),
                ("assistant Markdown link", [b"link fixture\r"], ["link fixture"]),
                ("assistant Markdown hyperlink", [b"link fixture\r"], ["link fixture"]),
                ("assistant Markdown hyperlink with visible target", [b"link fixture\r"], ["link fixture"]),
                ("assistant Markdown angle autolink", [b"angle link fixture\r"], ["angle link fixture"]),
                ("assistant Markdown bare URL", [b"bare link fixture\r"], ["bare link fixture"]),
                ("assistant Markdown email autolinks", [b"email link fixture\r"], ["email link fixture"]),
                ("changelog command", [(b"/changelog\r", b"Newer entry")], []),
                ("terminal capability settings", [b"link fixture\r"], ["link fixture"]),
                ("thinking command and selector", [(b"/thinking off\r", b"Thinking level: off"),
                 (b"/thinking\r", b"Thinking Level"), (b"off\x1b[D", b""), b"\rhello\r"], ["hello"]),
                ("image cell report and escape", [(b"/thinking\r", b"Thinking Level"),
                 (b"\x1b", b""), b"hello\r"], ["hello"]),
                ("session name command", [(b"/name\r", b"Usage: /name <name>"),
                 (b"/name fixture session\r", b"Session name set: fixture session"),
                 (b"/name\r", b"Session name: fixture session"), b"hello\r"], ["hello"]),
                ("project trust command and selector", [(b"/trust\r", b"Project trust"),
                 (b"j\r", b"Saved trust decision: trusted"), (b"/trust\r", b"inherited from"),
                 (b"\x1b", b"")], []),
                ("session export command", [b"hello\r",
                 (b'/export "exports/fixture session.jsonl"\r', b"Session exported to:"),
                 (b"/export\r", b"Cannot export in-memory session to HTML")], ["hello"]),
                ("Bash transcript", [(b"!printf '%s' shell-output\r", b"shell-output"),
                 (b"!!exit 7\r", b"(exit 7)"), b"hello\r"], ["hello"]),
                ("Bash tool transcript", [b"bash fixture\r", (b"\x0f", b"shell-output-1"),
                 (b"\x0f", b"Tool output: collapsed")], ["bash fixture",
                 "".join(f"shell-output-{i}\n" for i in range(1, 9))]),
                ("read tool transcript", [b"read fixture\r", (b"\x0f", b"read fixture output"),
                 (b"\x0f", b"Tool output: collapsed")], ["read fixture", "read fixture output\nlast line"]),
                ("read tool offset error", [b"read invalid range\r"],
                 ["read invalid range", "Offset 20 is beyond end of file (3 lines total)"]),
                ("write tool transcript", [b"write fixture\r", (b"\x0f", b"written line 12"),
                 (b"\x0f", b"Tool output: collapsed")],
                 ["write fixture", "Successfully wrote to write-fixture.txt"]),
                ("edit tool transcript", [b"edit fixture\r"], ["edit fixture",
                 "Successfully replaced 1 block(s) in edit-fixture.txt."]),
                ("edit tool missing text", [b"edit missing text\r"], ["edit missing text",
                 "Could not find the exact text in edit-fixture.txt. The old text must match exactly including all whitespace and newlines."]),
                ("model command and selector", [(b"/model not-a-model\r", b"No matching models"),
                 (b"x", b"-modelx"), (b"\x1b[45;5u", b"> not-a-model\x1b[7m"),
                 (b"\x1b[45;5u", b"Model Name:"), (b"alt", b"Model Name: Alternate fixture"),
                 (b"\x13", b"Default model: fixture/alternate"),
                 (b"/model fixture/demo\r", b"Model: demo"), b"hello\r"], ["hello"]),
                ("ls tool transcript", [b"ls fixture\r", (b"\x0f", b"note21.txt"),
                 (b"\x0f", b"Tool output: collapsed")],
                 ["ls fixture", "\n".join(f"note{i:02}.txt" for i in range(1, 22))]),
                ("find tool transcript", [b"find fixture\r"], ["find fixture", "note01.txt"]),
                ("grep tool transcript", [b"grep fixture\r"], ["grep fixture", "note01.txt:1: needle"]),
                ("new session command", [b"before\r", (b"/new\r", b"New session started"), b"after\r"],
                 ["before", "after"]),
                ("clone session command", [b"before\r",
                 (b"/clone\r", b"Cloned to new session"), b"after\r"], ["before", "after"]),
                ("fork command and message selector", [(b"/fork\r", b"No messages to fork from"),
                 b"before\r", b"draft\r", (b"/fork\r", b"Fork from Message"),
                 (b"\x1b", b""), (b"/fork\r", b"Fork from Message"),
                 (b"\r", b"Forked to new session"), b" edited\r"],
                 ["before", "draft", "draft edited"]),
                ("copy command", [(b"/copy\r", b"No agent messages to copy yet."),
                 b"hello\r", (b"/copy\r", b"Copied last agent message to clipboard")], ["hello"]),
                ("copy to desktop clipboard", [b"hello\r",
                 (b"/copy\r", b"Copied last agent message to clipboard")], ["hello"]),
                ("quit command", [b"hello\r"], ["hello"]),
            ]
            for mode in ["regular", "fullscreen"]:
                for scenario, keys, prompts in scenarios:
                    scenario_rows = 100 if scenario == "hotkeys command" else 28
                    start = len(Provider.prompts)
                    quit_command = scenario == "quit command"
                    settings_override = scenario == "terminal capability settings"
                    show_link_urls = scenario == "assistant Markdown hyperlink with visible target"
                    model_picker = scenario == "model command and selector"
                    cell_report = b"\x1b[6;20;10t" if scenario == "image cell report and escape" else None
                    search_tool = scenario.split()[0] if scenario in {
                        "ls tool transcript", "find tool transcript", "grep tool transcript",
                    } else None
                    enabled_tools = "bash" if scenario == "Bash tool transcript" else search_tool
                    edit_fixture = scenario in {"edit tool transcript", "edit tool missing text"}
                    if edit_fixture:
                        enabled_tools = "edit"
                        edited = pathlib.Path(directory, "edit-fixture.txt")
                        source = "".join(f"context row {i}\n" if i != 7 else "change old token\n" for i in range(1, 14))
                        expected_edit = source.replace("old", "new") if scenario == "edit tool transcript" else source
                        edited.write_text(source)
                    if model_picker:
                        catalog_path = agent / "models.json"
                        original_catalog = catalog_path.read_text()
                        catalog = json.loads(original_catalog)
                        catalog["providers"]["fixture"]["models"].append({"id": "alternate", "name": "Alternate fixture"})
                        catalog_path.write_text(json.dumps(catalog))
                    scenario_env = ({**env, "PI_HYPERLINKS": "1"}
                                    if settings_override or show_link_urls or scenario in {"assistant Markdown hyperlink", "assistant Markdown angle autolink",
                                                                          "assistant Markdown bare URL",
                                                                          "assistant Markdown email autolinks"}
                                    or search_tool == "ls" or scenario in {"read tool transcript", "write tool transcript"}
                                    else env)
                    if cell_report:
                        scenario_env = {**env, "PI_IMAGE_PROTOCOL": "kitty"}
                    if edit_fixture:
                        scenario_env = {**env, "PI_HYPERLINKS": "1"}
                    if scenario in {"changelog command", "slash command autocomplete"}:
                        scenario_env = {**env, "PI_PACKAGE_DIR": str(changelog_package), "PI_HYPERLINKS": "1"}
                        (agent / "settings.json").write_text(json.dumps({"lastChangelogVersion": "1.10.0"}))
                    if scenario in {"hotkeys command", "configured prompt history"}:
                        keybindings = agent / "keybindings.json"
                        keybindings.write_text(json.dumps(
                            {"app.model.select": ["ctrl+shift+m", "alt+f2"]} if scenario == "hotkeys command"
                            else {"tui.editor.historyPrevious": "ctrl+p", "tui.editor.historyNext": ["ctrl+n"]}
                        ))
                    if scenario in {"copy command", "copy to desktop clipboard"}:
                        scenario_env = {key: value for key, value in env.items() if key not in {
                            "WAYLAND_DISPLAY", "DISPLAY", "TERMUX_VERSION", "SSH_CONNECTION",
                            "SSH_CLIENT", "MOSH_CONNECTION", "PI_CLIPBOARD_OSC52",
                        }}
                    if scenario == "copy to desktop clipboard":
                        capture = pathlib.Path(directory, "clipboard-capture")
                        writer = pathlib.Path(directory, "wl-copy")
                        writer.write_text('#!/bin/sh\ntest "$PWD" = / && test "$*" = "-t text/plain" && cat > "$PI_TEST_CLIPBOARD"\n')
                        writer.chmod(0o700)
                        scenario_env.update(WAYLAND_DISPLAY="fixture", PI_TEST_CLIPBOARD=str(capture),
                                            PATH=f'{directory}:{env["PATH"]}')
                    if settings_override:
                        scenario_env["PI_TRUE_COLOR"] = "1"
                        (agent / "settings.json").write_text(json.dumps({
                            "terminal": {"hyperlinks": False, "trueColor": False},
                        }))
                    if show_link_urls:
                        (agent / "settings.json").write_text(json.dumps({"markdown": {"showLinkUrls": True}}))
                    expected = run(["node", str(upstream)], directory, scenario_env, mode, script=keys,
                                   quit_command=quit_command, tools=enabled_tools, cell_size_report=cell_report,
                                   rows=scenario_rows)
                    if model_picker:
                        saved_settings = agent / "settings.json"
                        defaults = json.loads(saved_settings.read_text())
                        assert (defaults["defaultProvider"], defaults["defaultModel"]) == ("fixture", "alternate")
                        saved_settings.unlink()
                    if scenario == "copy to desktop clipboard":
                        assert capture.read_bytes() == b"fixture reply"
                        capture.unlink()
                    if scenario == "write tool transcript":
                        written = pathlib.Path(directory, "write-fixture.txt")
                        assert written.read_text().splitlines() == [f"written line {i}" for i in range(1, 13)]
                        written.unlink()
                    if edit_fixture:
                        assert edited.read_text() == expected_edit
                        edited.write_text(source)
                    if scenario == "session export command":
                        exported = pathlib.Path(directory, "exports", "fixture session.jsonl")
                        expected_export = export_snapshot(exported)
                        exported.unlink()
                    if scenario == "project trust command and selector":
                        trust_path = agent / "trust.json"
                        assert json.loads(trust_path.read_text()) == {str(pathlib.Path(directory).parent): True}
                        trust_path.unlink()
                    actual = run([str(candidate)], directory, scenario_env, mode, script=keys,
                                 quit_command=quit_command, tools=enabled_tools, cell_size_report=cell_report,
                                 rows=scenario_rows)
                    if scenario == "session name command":
                        basename = pathlib.Path(directory).name
                        titles = [f"π - {basename}".encode(), f"π - fixture session - {basename}".encode()]
                        for frames in (expected, actual):
                            reports = re.findall(rb"\x1b\]0;([^\x07]*)\x07", frames[-1])
                            assert reports[0] == titles[0] and reports[-1] == titles[1], reports
                    if scenario == "hotkeys command":
                        for frames in (expected, actual):
                            screen = "\n".join(rendered_screen(frames[0], pi_root, scenario_rows))
                            assert "Ctrl+Shift+M/Alt+F2" in screen, screen
                    if scenario in {"hotkeys command", "configured prompt history"}:
                        keybindings.unlink()
                    if search_tool == "ls":
                        url = search_fixture.as_uri().encode()
                        assert all(b"\x1b]8;;" + url + b"\x1b\\" in frames[0] for frames in (expected, actual))
                    if scenario in {"read tool transcript", "write tool transcript"}:
                        path = "fixture.txt" if scenario == "read tool transcript" else "write-fixture.txt"
                        url = pathlib.Path(directory, path).as_uri().encode()
                        assert all(b"\x1b]8;;" + url + b"\x1b\\" in frames[0] for frames in (expected, actual))
                    if edit_fixture:
                        assert edited.read_text() == expected_edit
                        url = edited.as_uri().encode()
                        assert all(b"\x1b]8;;" + url + b"\x1b\\" in frames[0] for frames in (expected, actual))
                    if model_picker:
                        defaults = json.loads(saved_settings.read_text())
                        assert (defaults["defaultProvider"], defaults["defaultModel"]) == ("fixture", "alternate")
                        saved_settings.unlink()
                        catalog_path.write_text(original_catalog)
                    if scenario == "write tool transcript":
                        assert written.read_text().splitlines() == [f"written line {i}" for i in range(1, 13)]
                        written.unlink()
                    if scenario == "copy to desktop clipboard":
                        assert capture.read_bytes() == b"fixture reply"
                        capture.unlink()
                        assert all(b"\x1b]52;c;" not in frames[-1] for frames in (expected, actual))
                    if scenario == "copy command":
                        assert all(b"\x1b]52;c;Zml4dHVyZSByZXBseQ==\x07" in frames[-1] for frames in (expected, actual))
                    if settings_override:
                        (agent / "settings.json").unlink()
                        assert all(b"\x1b]8;;https://example.com\x1b\\" not in frames[0]
                                   and b"(https://example.com)" in frames[0]
                                   and b"\x1b[38;5;" in frames[0]
                                   for frames in (expected, actual)), (expected[0], actual[0])
                    if scenario == "assistant Markdown hyperlink":
                        assert all(b"\x1b]8;;https://example.com\x1b\\" in frames[0]
                                   for frames in (expected, actual)), (expected[0], actual[0])
                    if show_link_urls:
                        (agent / "settings.json").unlink()
                        assert all(b"\x1b]8;;https://example.com\x1b\\" in frames[0] and
                                   b"(https://example.com)" in frames[0] for frames in (expected, actual))
                    if scenario == "assistant Markdown angle autolink":
                        assert all("\x1b]8;;https://example.com/中文，路径\x1b\\".encode() in frames[0]
                                   for frames in (expected, actual)), (expected[0], actual[0])
                    if scenario == "assistant Markdown bare URL":
                        assert all("\x1b]8;;https://example.com/中文\x1b\\".encode() in frames[0]
                                   for frames in (expected, actual)), (expected[0], actual[0])
                    if scenario == "assistant Markdown email autolinks":
                        for address in (b"user@example.com", b"help@example.net"):
                            assert all(b"\x1b]8;;mailto:" + address + b"\x1b\\" in frames[0]
                                       for frames in (expected, actual)), (expected[0], actual[0])
                    if scenario in {"changelog command", "slash command autocomplete"}:
                        (agent / "settings.json").unlink()
                        for implementation, frames in (("Pi", expected), ("Rattle", actual)):
                            screen = rendered_screen(frames[-1], pi_root)
                            visible = "\n".join(screen)
                            assert "Not yet released." not in visible, (mode, implementation, screen)
                            assert 0 <= visible.find("Older entry") < visible.find("Newer entry"), (mode, implementation, screen)
                            assert b"/blob/v1.2.0/packages/coding-agent/docs/guide.md#intro" in frames[-1], (mode, implementation)
                            assert b"/tree/v1.1.0/packages/coding-agent/examples/" in frames[-1], (mode, implementation)
                    if scenario == "session export command":
                        assert export_snapshot(exported) == expected_export
                    if scenario == "project trust command and selector":
                        assert json.loads(trust_path.read_text()) == {str(pathlib.Path(directory).parent): True}
                        trust_path.unlink()
                    assert Provider.prompts[start:] == prompts * 2, (mode, scenario, Provider.prompts[start:])
                    if scenario == "new session command":
                        assert Provider.contexts[start:] == [["user"]] * 4, Provider.contexts[start:]
                    if scenario == "clone session command":
                        assert Provider.contexts[start:] == [["user"], ["user", "assistant", "user"]] * 2, Provider.contexts[start:]
                    if scenario == "fork command and message selector":
                        assert Provider.contexts[start:] == [["user"], ["user", "assistant", "user"],
                                                            ["user", "assistant", "user"]] * 2, Provider.contexts[start:]
                    if scenario == "Bash transcript":
                        assert Provider.contexts[start:] == [["user", "user"]] * 2, Provider.contexts[start:]
                    def scenario_screen(frame):
                        screen = rendered_screen(frame, pi_root, scenario_rows)
                        if scenario == "Bash tool transcript":
                            return [re.sub(r'^(" Took )\d\.\d(s +")', r'\g<1>0.0\2', row) for row in screen]
                        return screen

                    differences = ["".join(difflib.unified_diff(
                        scenario_screen(left), scenario_screen(right),
                        fromfile=f"Pinned Pi ({mode}, {scenario}, turn {index})",
                        tofile=f"Native Rattle ({mode}, {scenario}, turn {index})",
                    )) for index, (left, right) in enumerate(zip(expected, actual, strict=True), 1)]
                    if any(differences):
                        failures.extend(differences)
                    else:
                        print(f"Interactive PTY differential: {scenario} matched in {mode} mode ({len(keys)} frames)")
                stats_path = pathlib.Path(directory, "session-info.jsonl")
                saved_stats = json.dumps({"type": "session", "version": 3, "id": "session-info-fixture",
                                         "cwd": directory, "timestamp": "2026-01-01T00:00:00.000Z"}) + "\n"
                frames = []
                for command in [["node", str(upstream)], [str(candidate)]]:
                    stats_path.write_text(saved_stats)
                    before = len(Provider.prompts)
                    _, frame = run(command, directory, env, mode, script=[b"hello\r", (b"/session\r", b"Session Info")],
                                   session=stats_path)
                    assert Provider.prompts[before:] == ["hello"], Provider.prompts[before:]
                    frames.append(rendered_screen(frame, pi_root))
                difference = "".join(difflib.unified_diff(*frames, fromfile=f"Pinned Pi ({mode}, /session)",
                                                          tofile=f"Native Rattle ({mode}, /session)"))
                if difference:
                    failures.append(difference)
                else:
                    print(f"Interactive PTY differential: session info command matched in {mode} mode (1 frame)")
                summary_path = pathlib.Path(directory, "summaries.jsonl")
                timestamp = "2026-01-01T00:00:00.000Z"
                seed = [
                    {"type": "session", "version": 3, "id": "saved-summaries", "cwd": directory, "timestamp": timestamp},
                    {"type": "branch_summary", "id": "branch", "parentId": None, "fromId": "lost",
                     "summary": "Earlier **branch** context", "timestamp": timestamp},
                    {"type": "compaction", "id": "compact", "parentId": "branch", "firstKeptEntryId": "branch",
                     "summary": "Compacted `history` here", "tokensBefore": 1234, "timestamp": timestamp},
                ]
                custom_path = pathlib.Path(directory, "custom-messages.jsonl")
                skill_path = pathlib.Path(directory, "skill-message.jsonl")
                skill_message = '<skill name="fixture-skill" location="/fixture/SKILL.md">\nFixture **instructions**\n</skill>\n\nUser question'
                skill_entries = [
                    {**seed[0], "id": "skill-message"},
                    {"type": "message", "id": "skill", "parentId": None, "timestamp": timestamp,
                     "message": {"role": "user", "content": [{"type": "text", "text": skill_message}],
                                 "timestamp": 1767225600000}},
                ]
                skill_frames = []
                for launch in (["node", str(upstream)], [str(candidate)]):
                    skill_path.write_text("".join(json.dumps(entry) + "\n" for entry in skill_entries))
                    skill_frames.append(run(launch, directory, env, mode, session=skill_path,
                                            script=[(b"", b""), (b"\x0f", b"instructions")]))
                for index, (left, right) in enumerate(zip(*skill_frames, strict=True), 1):
                    diff = "".join(difflib.unified_diff(rendered_screen(left, pi_root), rendered_screen(right, pi_root),
                                                        fromfile=f"Pinned Pi ({mode}, skill, {index})",
                                                        tofile=f"Native Rattle ({mode}, skill, {index})"))
                    if diff:
                        failures.append(diff)
                    else:
                        print(f"Interactive PTY differential: skill invocation frame {index} matched in {mode} mode (1 frame)")
                custom_entries = [
                    {**seed[0], "id": "custom-messages"},
                    {"type": "custom_message", "id": "visible", "parentId": None, "timestamp": timestamp,
                     "customType": "fixture-note", "display": True,
                     "content": [{"type": "text", "text": "Visible **note**"},
                                 {"type": "text", "text": "Second paragraph"}]},
                    {"type": "custom_message", "id": "hidden", "parentId": "visible", "timestamp": timestamp,
                     "customType": "private-note", "display": False, "content": "Hidden content"},
                ]
                serialized = "".join(json.dumps(entry) + "\n" for entry in custom_entries)
                frames = []
                for launch in (["node", str(upstream)], [str(candidate)]):
                    custom_path.write_text(serialized)
                    frame, = run(launch, directory, env, mode, script=[], session=custom_path)
                    assert b"[fixture-note]" in frame and b"Second paragraph" in frame, frame
                    assert b"[private-note]" not in frame and b"Hidden content" not in frame, frame
                    frames.append(rendered_screen(frame, pi_root))
                diff = "".join(difflib.unified_diff(*frames, fromfile=f"Pinned Pi ({mode}, custom message)",
                                                   tofile=f"Native Rattle ({mode}, custom message)"))
                if diff:
                    failures.append(diff)
                else:
                    print(f"Interactive PTY differential: custom message matched in {mode} mode (1 frame)")
                image_path = pathlib.Path(directory, "image-result.jsonl")
                pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
                image_entries = [
                    {**seed[0], "id": "image-result"},
                    {"type": "message", "id": "call", "parentId": None, "timestamp": timestamp,
                     "message": {"role": "assistant", "api": "openai-completions", "provider": "fixture",
                                 "model": "demo", "stopReason": "toolUse", "timestamp": 1767225600000,
                                 "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                                           "totalTokens": 0, "cost": {"total": 0}},
                                 "content": [{"type": "toolCall", "id": "pixel-call", "name": "read",
                                              "arguments": {"path": "pixel.png"}}]}},
                    {"type": "message", "id": "image", "parentId": "call", "timestamp": timestamp,
                     "message": {"role": "toolResult", "toolCallId": "pixel-call", "toolName": "read",
                                 "isError": False, "timestamp": 1767225600000,
                                 "content": [{"type": "text", "text": "Read image file pixel.png [image/png]"},
                                             {"type": "image", "mimeType": "image/png", "data": pixel}]}},
                ]
                generic_path = pathlib.Path(directory, "generic-result.jsonl")
                generic_entries = [
                    {**seed[0], "id": "generic-result"},
                    {**image_entries[1], "message": {**image_entries[1]["message"], "content": [
                        {"type": "toolCall", "id": "unknown-success", "name": "fixture_add",
                         "arguments": {"values": [1, 2]}},
                        {"type": "toolCall", "id": "unknown-error", "name": "fixture_fail",
                         "arguments": {"label": "example"}},
                    ]}},
                    {**image_entries[2], "id": "ok", "message": {**image_entries[2]["message"],
                     "toolCallId": "unknown-success", "toolName": "fixture_add",
                     "content": [{"type": "text", "text": "Result: 3"}]}},
                    {**image_entries[2], "id": "error", "parentId": "ok", "message": {**image_entries[2]["message"],
                     "toolCallId": "unknown-error", "toolName": "fixture_fail", "isError": True,
                     "content": [{"type": "text", "text": "Fixture tool failed"}]}},
                ]
                frames = []
                for launch in (["node", str(upstream)], [str(candidate)]):
                    generic_path.write_text("".join(json.dumps(entry) + "\n" for entry in generic_entries))
                    frame, = run(launch, directory, env, mode, script=[], session=generic_path, rows=40)
                    screen = rendered_screen(frame, pi_root, 40)
                    plain = "".join(screen)
                    assert all(text in plain for text in ("fixture_add", "Result: 3", "fixture_fail", "Fixture tool failed")), screen
                    frames.append(screen)
                diff = "".join(difflib.unified_diff(*frames, fromfile=f"Pinned Pi ({mode}, generic tool)",
                                                   tofile=f"Native Rattle ({mode}, generic tool)"))
                if diff:
                    failures.append(diff)
                else:
                    print(f"Interactive PTY differential: generic tool success and error matched in {mode} mode (1 frame)")
                (agent / "settings.json").write_text(json.dumps({"terminal": {"imageWidthCells": 12}}))
                for protocol in ("none", "kitty", "iterm2", "kitty custom cells"):
                    frames = []
                    placements = []
                    resized_cells = protocol == "kitty custom cells"
                    image_protocol = "kitty" if resized_cells else protocol
                    for launch in (["node", str(upstream)], [str(candidate)]):
                        image_path.write_text("".join(json.dumps(entry) + "\n" for entry in image_entries))
                        fallback = protocol == "none" or (protocol == "iterm2" and mode == "fullscreen")
                        wait_for = b"[Image: [image/png] 1x1]" if fallback else b"Tool output: expanded"
                        initial, frame = run(launch, directory, {**env, "PI_IMAGE_PROTOCOL": image_protocol}, mode,
                                             session=image_path, script=[(b"", b""), (b"\x0f", wait_for)],
                                             cell_size_report=b"\x1b[6;18;18t" if resized_cells else None)
                        if image_protocol == "kitty":
                            matches = re.findall(rb"\x1b_G(a=T,[^;\x1b]+);" + re.escape(pixel.encode()) + rb"\x1b\\", frame)
                            assert matches, (mode, protocol, launch)
                            placements.append({tuple(sorted(value for value in match.split(b",")
                                                            if not value.startswith(b"i="))) for match in matches})
                        elif image_protocol == "iterm2":
                            matches = re.findall(rb"\x1b\]1337;File=([^:]+):" + re.escape(pixel.encode()) + rb"\x07", initial)
                            assert bool(matches) == (not fallback), (mode, protocol, launch)
                            placements.append(set(matches))
                        frames.append(rendered_screen(frame, pi_root))
                    assert not placements or placements[0] == placements[1], (protocol, placements)
                    if resized_cells:
                        assert any(b"c=12" in placement and b"r=12" in placement
                                   for placement in placements[1]), placements
                    scenario = f"read image {protocol if protocol != 'none' else 'fallback'}"
                    diff = "".join(difflib.unified_diff(*frames, fromfile=f"Pinned Pi ({mode}, {scenario})",
                                                       tofile=f"Native Rattle ({mode}, {scenario})"))
                    if diff:
                        failures.append(diff)
                    else:
                        print(f"Interactive PTY differential: {scenario} matched in {mode} mode (1 frame)")
                (agent / "settings.json").unlink()
                for scenario, fixture, marker in [
                    ("branch summary", seed[:2], b"Branch summary"),
                    ("compaction summary", [seed[0], {**seed[2], "parentId": None, "firstKeptEntryId": "compact"}],
                     b"Compacted from 1,234 tokens"),
                ]:
                    serialized = "".join(json.dumps(entry) + "\n" for entry in fixture)
                    summary_path.write_text(serialized)
                    expand = [(b"\x0f", b"Tool output: expanded"), (b"\x0f", b"Tool output: collapsed")]
                    left, *left_expansion = run(["node", str(upstream)], directory, env, mode, script=[(b"", b""), *expand],
                                                session=summary_path)
                    summary_path.write_text(serialized)
                    right, *right_expansion = run([str(candidate)], directory, env, mode, script=[(b"", b""), *expand],
                                                  session=summary_path)
                    assert marker in left and marker in right, (scenario, left[-800:], right[-800:])
                    diff = "".join(difflib.unified_diff(rendered_screen(left, pi_root),
                        rendered_screen(right, pi_root), fromfile=f"Pinned Pi ({mode}, {scenario})",
                        tofile=f"Native Rattle ({mode}, {scenario})"))
                    if diff:
                        failures.append(diff)
                    else:
                        print(f"Interactive PTY differential: {scenario} matched in {mode} mode (1 frame)")
                    for state, upstream_frame, native_frame in zip(["expanded", "collapsed"], left_expansion, right_expansion, strict=True):
                        diff = "".join(difflib.unified_diff(rendered_screen(upstream_frame, pi_root),
                            rendered_screen(native_frame, pi_root), fromfile=f"Pinned Pi ({mode}, {state} {scenario})",
                            tofile=f"Native Rattle ({mode}, {state} {scenario})"))
                        if diff:
                            failures.append(diff)
                        else:
                            print(f"Interactive PTY differential: {state} {scenario} matched in {mode} mode (1 frame)")
                settings_path = agent / "settings.json"
                settings_path.write_text(json.dumps({"compaction": {"keepRecentTokens": 1}}))
                compact_seed = [seed[0]]
                for entry_id, parent, role, content in [
                    ("previous", None, "user", "previous prompt"),
                    ("reply", "previous", "assistant", "previous reply"),
                    ("retained", "reply", "user", "retained prompt"),
                ]:
                    message = {"role": role, "content": [{"type": "text", "text": content}], "timestamp": 1}
                    if role == "assistant":
                        message.update(api="openai-completions", provider="fixture", model="demo", stopReason="stop",
                                       usage={"input": 5, "output": 3, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 8,
                                              "cost": dict.fromkeys(["input", "output", "cacheRead", "cacheWrite", "total"], 0)})
                    compact_seed.append({"type": "message", "id": entry_id, "parentId": parent,
                                         "timestamp": timestamp, "message": message})
                script = [(b"/compact Preserve fixture details.\r", b"earlier messages compacted"),
                          (b"/compact\r", b"Already compacted")]
                frames = []
                for command in [["node", str(upstream)], [str(candidate)]]:
                    summary_path.write_text("".join(json.dumps(entry) + "\n" for entry in compact_seed))
                    start = len(Provider.prompts)
                    frames.append(run(command, directory, env, mode, script=script, session=summary_path))
                    requests = Provider.prompts[start:]
                    assert len(requests) == 1 and "Preserve fixture details." in requests[0], requests
                    entries = [json.loads(line) for line in summary_path.read_text().splitlines()]
                    compacted, = [entry for entry in entries if entry["type"] == "compaction"]
                    assert compacted["firstKeptEntryId"] == "retained", compacted
                settings_path.unlink()
                differences = ["".join(difflib.unified_diff(rendered_screen(left, pi_root),
                    rendered_screen(right, pi_root), fromfile=f"Pinned Pi ({mode}, /compact, frame {index})",
                    tofile=f"Native Rattle ({mode}, /compact, frame {index})"))
                    for index, (left, right) in enumerate(zip(*frames, strict=True), 1)]
                if any(differences):
                    failures.extend(differences)
                else:
                    print(f"Interactive PTY differential: manual compaction and rejection matched in {mode} mode (2 frames)")
            assert not failures, "\n" + "\n".join(failures)
finally:
    server.shutdown()
    server.server_close()
