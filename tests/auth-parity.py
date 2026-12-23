"""Runs the commands of `pi auth` with Pi and the port, and compares what they print and store."""

import concurrent.futures
import difflib
import fcntl
import importlib.util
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
import time
import urllib.parse
import urllib.request

root = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root / "tests"))
spec = importlib.util.spec_from_file_location("live", root / "tests/interactive-live.py")
live = importlib.util.module_from_spec(spec)
spec.loader.exec_module(live)

FUTURE = 4102444800000
SOON = int(time.time() * 1000) + 12 * 60000
KEY = {"type": "api_key", "key": "stored-key"}


def account(expires=FUTURE, **more):
    return {"type": "oauth", "access": "access-token", "refresh": "refresh-token", "expires": expires, **more}


TOKENS = (200, {"access_token": "new-access", "refresh_token": "new-refresh", "expires_in": 7200, "scope": "gateway"})
SHORT = (200, {**TOKENS[1], "expires_in": 600})
CONFIG = (200, {"baseUrl": "https://example.com/v1", "models": [{"id": "first", "name": "First", "input": ["text"], "reasoning": False, "contextWindow": 1000, "maxTokens": 100,
                                                                 "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]})
CUSTOM = {"providers": {"own": {"name": "Own Server", "baseUrl": "https://example.com/v1", "api": "openai-completions", "apiKey": "$OWN_KEY", "models": [{"id": "claude-own"}]},
                        "headed": {"baseUrl": "https://example.com/v1", "api": "openai-completions", "apiKey": "head", "authHeader": True, "models": [{"id": "headed"}]}}}


def case(*args, auth=None, env=None, models=None, steps=None, gateway=None, tokens=(), files=None):
    return {"args": args, "auth": auth, "env": env or {}, "models": models, "steps": steps, "gateway": gateway, "tokens": tokens, "files": files or {}}


def check(*args, **more):
    return case("check", *args, **more)


CASES = {
    "help": case(), "help word": case("help"), "help option": case("check", "-h"), "unknown command": case("renew"),
    "check a key": check("--provider", "openai", auth={"openai": KEY}), "check json": check("--provider", "openai", "--json", auth={"openai": KEY}),
    "check credentials": check("--provider", "openai", "--credentials", auth={"openai": KEY}),
    "check json credentials": check("--provider", "openai", "--credentials", "--json", auth={"openai": KEY}),
    "check nothing": check("--provider", "openai"), "check nothing json": check("--provider", "openai", "--json"),
    "check unknown": check("--provider", "nobody", "--json"), "check environment": check("--provider", "openai", "--json", "--credentials", env={"OPENAI_API_KEY": "from-env"}),
    "check model": check("--model", "claude-opus-4-6", "--json", env={"ANTHROPIC_API_KEY": "from-env"}), "check no model": check("--model", "no-such-model-at-all", "--json"),
    "check provider and model": check("--provider", "anthropic", "--model", "no-such-model-at-all", "--json", auth={"anthropic": KEY}),
    "check command": check("--provider", "openai", "--json", "--credentials", auth={"openai": {"type": "api_key", "key": "!echo made"}}),
    "check failing command": check("--provider", "openai", "--json", auth={"openai": {"type": "api_key", "key": "!false"}}),
    "check broken auth": check("--provider", "openai", "--json", files={"auth.json": "{"}), "check broken models": check("--provider", "openai", "--json", files={"models.json": "{"}),
    "check without provider": check(), "check option": check("--fast"), "check option of another": check("--min-expiry", "5m"), "check message": check("--provider", "openai", "hello"),
    "check account": check("--provider", "radius", "--json", "--credentials", auth={"radius": account()}),
    "check expired account": check("--provider", "radius", "--json", "--credentials", auth={"radius": account(5)}, tokens=[TOKENS], gateway={}),
    "check expired account as it is": check("--provider", "radius", "--json", "--credentials", "--no-refresh", auth={"radius": account(5)}),
    "check refused account": check("--provider", "radius", "--json", auth={"radius": account(5)}, tokens=[(400, {"error": "invalid_grant"})], gateway={}),
    "check bearer": check("--provider", "anthropic", "--json", "--credentials", env={"ANTHROPIC_AUTH_TOKEN": "bearer"}),
    "check cloudflare": check("--provider", "cloudflare-ai-gateway", "--json", auth={"cloudflare-ai-gateway": {**KEY, "env": {"CLOUDFLARE_ACCOUNT_ID": "a", "CLOUDFLARE_GATEWAY_ID": "b"}}}),
    "check cloudflare credentials": check("--provider", "cloudflare-ai-gateway", "--json", "--credentials", auth={"cloudflare-ai-gateway": {**KEY, "env": {"CLOUDFLARE_ACCOUNT_ID": "a", "CLOUDFLARE_GATEWAY_ID": "b"}}}),
    "check own provider": check("--provider", "own", "--json", "--credentials", models=CUSTOM, env={"OWN_KEY": "own"}), "check own provider without key": check("--provider", "own", "--json", models=CUSTOM),
    "check api key": check("--provider", "openai", "--api-key", "x"), "check empty provider": check("--provider", " "), "check missing value": check("--provider"),
    "print key": case("print-api-key", "--provider", "openai", auth={"openai": KEY}), "print key of model": case("print-api-key", "--model", "gpt-5.2", auth={"openai": KEY}),
    "print key of several": case("print-api-key", "--model", "claude-opus-4-6", auth={"openrouter": KEY, "anthropic": KEY}),
    "print key of no model": case("print-api-key", "--model", "no-such-model-at-all", auth={"openai": KEY}),
    "print key of unknown": case("print-api-key", "--provider", "nobody"), "print no key": case("print-api-key", "--provider", "openai"), "print key without provider": case("print-api-key"),
    "print key of account": case("print-api-key", "--provider", "radius", auth={"radius": account()}), "print key json": case("print-api-key", "--provider", "openai", "--json"),
    "print key with header": case("print-api-key", "--provider", "headed", models=CUSTOM), "print key of own model": case("print-api-key", "--model", "own/claude-own", models=CUSTOM, env={"OWN_KEY": "own"}),
    "print failing key": case("print-api-key", "--provider", "openai", auth={"openai": {"type": "api_key", "key": "!false"}}),
    "print bearer from environment": case("print-api-key", "--provider", "anthropic", env={"ANTHROPIC_AUTH_TOKEN": "bearer"}),
    "print token": case("print-bearer-token", "--provider", "radius", auth={"radius": account()}), "print token of key": case("print-bearer-token", "--provider", "openai", auth={"openai": KEY}),
    "print token of subscription": case("print-bearer-token", "--provider", "anthropic", auth={"anthropic": account()}, env={"ANTHROPIC_API_KEY": "other"}),
    "print renewed token": case("print-bearer-token", "--provider", "radius", auth={"radius": account(SOON)}, tokens=[TOKENS], gateway={}),
    "print token soon": case("print-bearer-token", "--provider", "radius", "--min-expiry", "6m", auth={"radius": account(SOON)}),
    "print short token": case("print-bearer-token", "--provider", "radius", "--min-expiry", "1h", auth={"radius": account(SOON)}, tokens=[SHORT], gateway={}),
    "print token bad duration": case("print-bearer-token", "--min-expiry", "soon"), "print token no duration": case("print-bearer-token", "--min-expiry"),
    "log out": case("logout", "OpenAI", auth={"openai": KEY, "other": KEY}), "log out of account": case("logout", "radius", auth={"radius": account()}),
    "log out of nothing": case("logout", "openai", "--offline"), "log out of unknown": case("logout", "nobo\x1bdy", auth={"zed": KEY, "openai": KEY}), "log out of unknown empty": case("logout", "nobody"),
    "log out of extension": case("logout", "zed", auth={"zed": KEY}), "log out without name": case("logout"), "log out of two": case("logout", "a", "b"), "log out option": case("logout", "--all"),
    "log in without name": case("login"), "log in option": case("login", "radius", "--fast"), "log in both": case("login", "radius", "--api-key", "--no-browser"),
    "log in to unknown": case("login", "nobody"), "log in without terminal": case("login", "radius"),
    "log in with key": case("login", "openai", "--api-key", steps=[("Enter", "my-kex\x7fy\x1b[A\r")]), "log in with key of provider": case("login", "Mistral", steps=[("Enter", "é\x7fkey\r")]),
    "log in to cloudflare": case("login", "cloudflare-ai-gateway", steps=[("API key: ", "key\r"), ("account ID: ", "accu\x7fount\r"), ("Gateway ID: ", "gate\r")]),
    "log in with key cancelled": case("login", "openai", "--api-key", steps=[("Enter", "my\x03")]), "log in with field cancelled": case("login", "cloudflare-workers-ai", steps=[("API key: ", "key\r"), ("account ID: ", "acc\x03")]),
    "log in with field ended": case("login", "cloudflare-workers-ai", steps=[("API key: ", "key\r"), ("account ID: ", "\x04")]),
    "log in without key login": case("login", "openai-codex", "--api-key", steps=[]),
    "log in with browser": case("login", "radius", steps=[("ORIGIN", None)], tokens=[TOKENS], gateway={"config": CONFIG}, files={"mcp.json": "{}"}),
    "log in with pasted address": case("login", "radius", "--offline", steps=[("PASTE", None)], tokens=[TOKENS], gateway={"config": CONFIG}, files={"mcp.json": '{"mcpServers": {"tools": {"url": "https://radius.pi.dev/mcp/"}}}'}),
    "log in with bad address": case("login", "radius", steps=[("bar here:", "nonsense\r")], gateway={}), "log in with browser cancelled": case("login", "radius", steps=[("bar here:", "\x03")], gateway={}),
    "log in with code": case("login", "radius", "--no-browser", steps=[], tokens=[(400, {"error": "authorization_pending"}), TOKENS], gateway={"config": (500, {})}),
    "log in with code cancelled": case("login", "radius", "--no-browser", steps=[("Waiting", "\x03")], gateway={}, tokens=[(400, {"error": "authorization_pending"})] * 9),
    "log in with code denied": case("login", "radius", "--no-browser", steps=[], tokens=[(400, {"error": "access_denied"})], gateway={}),
}


def run(command, scenario, directory):
    """Returns everything that can be seen of a run."""
    agent = directory / "agent"
    agent.mkdir(parents=True)
    programs = directory / "programs"
    programs.mkdir()
    (programs / "xdg-open").write_text(f'#!/bin/sh\necho "$1" >> {directory}/opened\n')
    (programs / "xdg-open").chmod(0o755)
    if scenario["auth"] is not None:
        (agent / "auth.json").write_text(json.dumps(scenario["auth"]))
    if scenario["models"]:
        (agent / "models.json").write_text(json.dumps(scenario["models"]))
    for path, content in scenario["files"].items():
        (agent / path).write_text(content)
    env = {key: value for key, value in os.environ.items() if not key.startswith(("AWS_", "ANTHROPIC_", "GOOGLE_", "PI_")) and not key.endswith(("_API_KEY", "_TOKEN"))}
    env.update(scenario["env"], HOME=str(directory), NO_COLOR="1", TERM="xterm-256color", PI_CODING_AGENT_DIR=str(agent), PATH=f"{programs}:{env['PATH']}", DISPLAY=":0",
               PI_PACKAGE_DIR=str(live.pi_root / "packages/coding-agent"), PI_SKIP_VERSION_CHECK="1")
    server = None
    if scenario["gateway"] is None:
        env["PI_OFFLINE"] = "1"
    else:
        server = live.Server()
        server.gateway = scenario["gateway"]
        server.released.release(9)
        for answer in scenario["tokens"]:
            server.tokens.put(answer)
        env["PI_RATTLE_CATALOG_URL"] = f"http://127.0.0.1:{server.server_port}"
        if command[0] == "node":
            command = ["node", "--import", str(root / "tests/catalog-preload.mjs"), *command[1:]]
    command = [*command, "auth", *scenario["args"]]
    if scenario["steps"] is None:
        done = subprocess.run(command, cwd=directory, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        seen = [f"exit {done.returncode}", "--- output", done.stdout, "--- errors", done.stderr]
    else:
        seen = talk(command, scenario["steps"], directory, env)
    for path in ("agent/auth.json", "agent/mcp.json", "opened"):
        content = (directory / path).read_text() if (directory / path).exists() else ""
        if path.endswith("json") and content not in ("", "{"):
            # The port writes auth.json without line breaks, and no file where there is nothing to store.
            parsed = json.loads(content)
            content = json.dumps(parsed, indent=1) if parsed else ""
        seen += [f"--- {path}", content]
    if server:
        store = agent / "models-store.json"
        seen += ["--- models", ", ".join(model["id"] for entry in json.loads(store.read_text()).values() for model in entry["models"] or []) if store.exists() else ""]
        seen.append("--- requests")
        while not server.requests.empty():
            seen.append(str(server.requests.get()))
        server.shutdown()
    text = "\n".join(seen).replace(str(directory), "DIR")
    text = re.sub(r"127\.0\.0\.1:(?!1456)\d+", "HOST", re.sub(r"127\.0\.0\.1%3A\d+|127\.0\.0\.1:\d+/oauth", "CALLBACK", text))
    text = re.sub(r"(state|code_challenge)=[\w-]+", r"\1=...", text)
    return re.sub(r'("expires": )1[789]\d{11}', r"\1TIME", text)


def talk(command, steps, directory, env):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (50, 400))
    child = subprocess.Popen(command, cwd=directory, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
                             preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
    os.close(slave)
    output = bytearray()

    def read(until):
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if until is not None and until in output.decode(errors="replace"):
                return
            if select.select([master], [], [], 0.1)[0]:
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    return
        raise AssertionError((command[0], steps, output.decode(errors="replace")))

    try:
        for expected, keys in steps:
            read("bar here:" if keys is None else expected)
            time.sleep(0.4)
            if keys is None:
                url = re.search(r"http\S+/authorize\?\S+", output.decode())[0]
                asked = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
                back = asked["redirect_uri"] + "?" + urllib.parse.urlencode({"state": asked["state"], "code": "the-code"})
                if expected == "ORIGIN":
                    urllib.request.urlopen(back, timeout=20).read()
                    continue
                keys = back + "\r"
            os.write(master, keys.encode())
        read(None)
        code = child.wait(timeout=20)
    finally:
        if child.poll() is None:
            child.kill()
        os.close(master)
    screen = plain(output.decode(errors="replace"))
    return [f"exit {code}", "--- terminal", screen]


def plain(output):
    """The text that a terminal shows, for output that only ever changes its last line."""
    lines, column = [""], 0
    for part in re.findall(r"\x1b\[[\d;?]*[A-Za-z]|.", output, re.S):
        if part == "\n":
            lines.append("")
            column = 0
        elif part == "\r":
            column = 0
        elif part == "\b":
            column = max(column - 1, 0)
        elif part.startswith("\x1b["):
            if part[-1] == "G":
                column = int(part[2:-1] or 1) - 1
            elif part[-1] == "J" or part[-1] == "K":
                lines[-1] = lines[-1][:column]
        else:
            lines[-1] = lines[-1][:column].ljust(column) + part + lines[-1][column + 1:]
            column += 1
    return "\n".join(line.rstrip() for line in lines)


def compare(name):
    with tempfile.TemporaryDirectory(prefix="pi-auth-") as directory:
        results = []
        for index, command in enumerate((["node", str(live.pi_root / "packages/coding-agent/dist/cli.js")], [str(live.candidate)])):
            try:
                results.append(run(command, CASES[name], pathlib.Path(directory) / str(index)))
            except Exception as error:
                results.append(f"{type(error).__name__}: {error}")
    if results[0] == results[1]:
        return True
    print(f"## {name}\n" + "\n".join(list(difflib.unified_diff(results[0].split("\n"), results[1].split("\n"), "Pi", "port", lineterm="", n=2))))
    return False


if __name__ == "__main__":
    names = sys.argv[1:] or list(CASES)
    # The sign-ins with a browser all want the same port.
    browser = [name for name in names if CASES[name]["args"][:2] == ("login", "radius") and CASES[name]["steps"]]
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        passed = list(pool.map(compare, [name for name in names if name not in browser]))
    passed += [compare(name) for name in browser]
    print(f"{sum(passed)} of {len(passed)} auth commands match")
    sys.exit(not all(passed))
