#!/usr/bin/env python3
"""Saves Claude Code sessions to the code-sessions Worker.

As a hook it reads the hook's JSON from stdin and sends whatever the transcript gained since last time.
Run by hand:  save-session.py --all   sends every transcript on this machine.
It never blocks or fails a session: problems only go to ~/.claude/code-sessions/log.txt.
"""
import base64, fcntl, hashlib, json, os, re, socket, subprocess, sys, time
import urllib.error, urllib.parse, urllib.request
from pathlib import Path

CONFIG = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
HOME = CONFIG / "code-sessions"
URL = os.environ.get("CODE_SESSIONS_URL", "https://code-sessions.reloru.workers.dev").rstrip("/")
BATCH_CHARS, BATCH_PIECES, PIECE_CHARS = 1_500_000, 200, 20_000

SECRET_NAME = re.compile(r"TOKEN|SECRET|PASSW|PRIVATE|CREDENTIAL|API_?KEY|_KEY$|_PAT$|^PAT$|AUTH", re.I)
SECRET_SHAPES = [
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)", re.S), "private key"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{20,}"), "API key"),
    (re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{18,})"), "Git token"),
    (re.compile(r"\b(?:cfut|cfat|cfk)_[A-Za-z0-9_-]{30,}"), "Cloudflare token"),
    (re.compile(r"\b(?:hf_[A-Za-z0-9]{30,}|dckr_pat_[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{40,})"), "token"),
    (re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{35}"), "cloud key"),
    (re.compile(r"\bxox[abeoprs]-[A-Za-z0-9-]{10,}|\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9+/=]{20,}|\bcs_[0-9a-f]{48}\b"), "key"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), "login token"),
    (re.compile(r"(?i)(?<=bearer )[A-Za-z0-9._~+/=-]{20,}"), "token"),
    (re.compile(r"(?<=://)[^\s/:@]+:[^\s/@]+(?=@)"), "login"),
]


def log(message):
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        path = HOME / "log.txt"
        if path.exists() and path.stat().st_size > 200_000:
            path.write_text("")
        with path.open("a") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
    except OSError:
        pass


def saving_key():
    key = os.environ.get("CODE_SESSIONS_KEY", "").strip()
    path = HOME / "key"
    return key or (path.read_text().strip() if path.exists() else "")


def make_mask(env):
    """Hides the exact value of every secret-looking environment variable, then anything shaped like a key."""
    known = {}
    for name, value in env.items():
        value = value.strip()
        if not SECRET_NAME.search(name) or len(value) < 8 or value.startswith("/") or value.lower() in ("disabled", "required"):
            continue
        if value.isdigit() and len(value) < 12:
            continue
        for form in (value, urllib.parse.quote(value, safe=""), base64.b64encode(value.encode()).decode(), json.dumps(value)[1:-1]):
            known[form] = name
    exact = re.compile("|".join(re.escape(v) for v in sorted(known, key=len, reverse=True))) if known else None

    def mask(text):
        if exact:
            text = exact.sub(lambda m: f"[hidden {known[m.group(0)]}]", text)
        for shape, label in SECRET_SHAPES:
            text = shape.sub(f"[hidden {label}]", text)
        return text

    return mask


def plain(content):
    """Text of a message part. Pictures and files become a short note."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(filter(None, (plain(part) for part in content)))
    if isinstance(content, dict):
        kind = content.get("type")
        if kind == "text":
            return content.get("text") or ""
        if kind in ("image", "document"):
            return f"[{kind}]"
        if kind == "tool_reference":
            return f"[loaded tool {content.get('tool_name', '')}]"
        if "content" in content:
            return plain(content["content"])
        return json.dumps(content, ensure_ascii=False)
    return "" if content is None else str(content)


def command_text(data):
    """Shows a tool call as a person would read it: the command or file first, then the other inputs."""
    if not isinstance(data, dict):
        return plain(data)
    lines = [str(data[k]) for k in ("command", "file_path", "url", "query", "pattern", "prompt") if data.get(k)]
    lines += [f"{k}: {v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)}" for k, v in data.items()
              if k not in ("command", "file_path", "url", "query", "pattern", "prompt")]
    return "\n".join(lines) or "(no input)"


class Reader:
    """Turns transcript lines into pieces. Tool names are remembered so a result can name its command."""

    def __init__(self, mask, agent=""):
        self.mask, self.agent, self.tools, self.title, self.first = mask, agent, {}, "", ""
        self.cwd = self.branch = ""

    def read(self, raw):
        try:
            line = json.loads(raw)
        except ValueError:
            return
        if not isinstance(line, dict):
            return
        kind = line.get("type")
        if kind == "custom-title" and line.get("customTitle"):
            self.title = line["customTitle"]
        elif kind == "ai-title" and line.get("aiTitle"):
            self.title = line["aiTitle"]
        self.cwd = line.get("cwd") or self.cwd
        self.branch = line.get("gitBranch") or self.branch
        base = line.get("uuid") or hashlib.sha256(raw).hexdigest()[:32]
        at = line.get("timestamp") or ""
        for i, (what, tool, text) in enumerate(self.parts(line)):
            text = self.mask(text).replace("\x00", "")
            if not text.strip():
                continue
            if what == "user" and not self.first:
                self.first = " ".join(text.split())[:120]
            for j in range(0, len(text), PIECE_CHARS):
                yield {"id": f"{base}:{i}:{j // PIECE_CHARS}", "agent": self.agent, "at": at, "kind": what, "tool": tool,
                       "text": text[j:j + PIECE_CHARS]}

    def parts(self, line):
        kind = line.get("type")
        if kind == "attachment":
            attached = line.get("attachment") or {}
            if attached.get("type") == "queued_command":  # a message sent while Claude was working
                yield ("user" if attached.get("commandMode", "prompt") == "prompt" else "system"), "", plain(attached.get("prompt"))
            else:
                yield "system", str(attached.get("type") or ""), plain(line.get("rendered"))
            return
        if kind == "system":
            yield "system", str(line.get("subtype") or ""), plain(line.get("content"))
            return
        if kind not in ("user", "assistant"):
            return
        content = (line.get("message") or {}).get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content or []
        hidden = line.get("isMeta") or line.get("isCompactSummary")
        for block in blocks:
            if not isinstance(block, dict):
                continue
            what = block.get("type")
            if what == "text":
                yield ("claude" if kind == "assistant" else "system" if hidden else "user"), "", block.get("text") or ""
            elif what == "thinking":
                yield "thinking", "", block.get("thinking") or ""
            elif what in ("tool_use", "server_tool_use", "mcp_tool_use"):
                self.tools[block.get("id")] = block.get("name") or ""
                yield "command", block.get("name") or "", command_text(block.get("input"))
            elif what and what.endswith("tool_result"):
                text = plain(block.get("content"))
                yield "output", self.tools.get(block.get("tool_use_id"), ""), text
                saved = re.search(r"saved to:? (\S*/tool-results/[^\s]+)", text)
                if saved and os.path.isfile(saved.group(1)):  # long results are cut in the transcript and kept in a file
                    with open(saved.group(1), errors="replace") as f:
                        yield "output", self.tools.get(block.get("tool_use_id"), ""), f.read(5_000_000)
            elif what in ("image", "document"):
                yield ("system" if hidden else "user"), "", f"[{what}]"


def send(key, session, pieces):
    body = json.dumps({"session": session, "pieces": pieces}, ensure_ascii=False).encode("utf-8", "replace")
    request = urllib.request.Request(f"{URL}/api/ingest", body, {
        "authorization": f"Bearer {key}", "content-type": "application/json", "user-agent": "code-sessions-hook/1"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            detail = error.read(300).decode("utf-8", "replace")
            if error.code < 500 and error.code != 429:
                raise RuntimeError(f"server said {error.code}: {detail}") from None
        except OSError as error:
            detail = str(error)
        time.sleep(2 ** attempt)
    raise RuntimeError(f"could not send: {detail}")


def git(cwd, *args):
    try:
        return subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def about(transcript, cwd, own_id):
    remote = os.environ.get("CLAUDE_CODE_REMOTE_SESSION_ID", "") if own_id else ""
    cloud = re.sub(r"^cse_", "session_", remote)
    origin = git(cwd, "remote", "get-url", "origin") if cwd else ""
    found = re.search(r"([^/:]+/[^/]+?)(?:\.git)?/?$", origin)
    return {
        "id": cloud or f"{socket.gethostname()}:{transcript.stem}",
        "link": f"https://claude.ai/code/{cloud}" if cloud else "",
        "source": "cloud" if cloud else "vm",
        "repo": found.group(1) if found else (Path(cwd).name if cwd else ""),
    }


def settle(path):
    """The transcript is written a moment after the hook starts, so wait until it stops growing."""
    size, quiet = -1, 0
    for _ in range(40):
        now = path.stat().st_size if path.exists() else 0
        quiet = quiet + 1 if now == size else 0
        if quiet >= 4:
            return
        size = now
        time.sleep(0.5)


def save(transcript, key, mask, cwd="", own_id=True):
    marks = HOME / "sent"
    marks.mkdir(parents=True, exist_ok=True)
    total, session = 0, None
    files = [transcript, *sorted(transcript.with_suffix("").glob("subagents/**/*.jsonl"))]
    for path in files:
        if not path.exists():
            continue
        mark = marks / hashlib.sha256(str(path).encode()).hexdigest()[:24]
        done = json.loads(mark.read_text()) if mark.exists() else {"offset": 0, "tools": {}, "title": "", "first": ""}
        if done["offset"] > path.stat().st_size:
            done["offset"] = 0
        reader = Reader(mask, "" if path == transcript else path.stem)
        reader.tools, reader.title, reader.first = done["tools"], done["title"], done["first"]
        with path.open("rb") as f:
            f.seek(done["offset"])
            pieces, chars, position = [], 0, done["offset"]

            def flush():
                nonlocal session, total, pieces, chars
                if session is None:
                    session = about(transcript, cwd or reader.cwd, own_id)
                if path == transcript:
                    session.update(title=reader.title or reader.first, branch=reader.branch)
                for start in range(0, len(pieces), BATCH_PIECES):
                    total += send(key, session, pieces[start:start + BATCH_PIECES]).get("added", 0)
                pieces, chars = [], 0
                mark.write_text(json.dumps({"offset": position, "tools": dict(list(reader.tools.items())[-200:]),
                                            "title": reader.title, "first": reader.first}))

            for raw in f:
                if not raw.endswith(b"\n"):
                    break  # half-written line: next time
                position += len(raw)
                for piece in reader.read(raw):
                    if pieces and chars + len(piece["text"]) > BATCH_CHARS:
                        # A line's pieces may span two sends; repeats are ignored by id.
                        keep = position
                        position -= len(raw)
                        flush()
                        position = keep
                    pieces.append(piece)
                    chars += len(piece["text"])
            if position > done["offset"]:
                flush()
    return total


def main():
    key = saving_key()
    if not key:
        log("no CODE_SESSIONS_KEY, nothing sent")
        if "--all" in sys.argv:
            print("No key found. Set CODE_SESSIONS_KEY first.")
        return
    mask = make_mask({**os.environ, "CODE_SESSIONS_KEY": key})
    HOME.mkdir(parents=True, exist_ok=True)
    if "--all" in sys.argv:
        for transcript in sorted((CONFIG / "projects").glob("*/*.jsonl")):
            try:
                print(f"{transcript.stem}: {save(transcript, key, mask, own_id=False)} new pieces")
            except (OSError, RuntimeError, ValueError) as error:
                print(f"{transcript.stem}: {error}")
        return
    hook = json.load(sys.stdin)
    transcript = Path(hook.get("transcript_path") or "")
    if not transcript.name:
        return
    if os.fork():
        return  # the session goes on at once; the copy below keeps running even if Claude Code closes
    os.setsid()
    quiet = os.open(os.devnull, os.O_RDWR)
    for stream in (0, 1, 2):
        os.dup2(quiet, stream)
    with (HOME / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        settle(transcript)
        added = save(transcript, key, mask, hook.get("cwd") or "")
        if added:
            log(f"{hook.get('hook_event_name')}: saved {added} pieces of {transcript.stem}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # a hook must never disturb the session
        log(f"{type(error).__name__}: {error}")
