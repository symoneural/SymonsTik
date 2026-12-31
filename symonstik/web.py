"""The front end: a page on this machine for running the agent and approving its edits."""
import argparse
import hmac
import json
import re
import secrets
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from urllib.parse import parse_qs, urlsplit

from . import astra_agent, claude_agent, voice
from .tools import Toolbox

AGENTS = {"claude": claude_agent, "astra": astra_agent}
EFFORTS = ("low", "medium", "high", "xhigh", "max")
MAX_AUDIO = 50 * 1024 * 1024
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


class Session:
    """One run at a time. The page polls `state`; the agent thread calls `emit` and `ask`."""

    def __init__(self, layers: list[str], auto: bool, max_turns: int):
        self.cond = threading.Condition()
        self.events: list[dict] = []
        self.pending: dict | None = None
        self.answer: tuple[bool, str] | None = None
        self.running = False
        self.max_turns = max_turns
        self.box = Toolbox(layers, self.emit, self.ask, auto)

    def emit(self, kind: str, text: str) -> None:
        with self.cond:
            self.events.append({"kind": kind, "text": ANSI.sub("", text)})

    def ask(self, request: dict) -> tuple[bool, str]:
        with self.cond:
            self.answer = None
            self.pending = {"id": secrets.token_hex(8), **request}
            while self.answer is None and not self.box.stopped.is_set():
                self.cond.wait(1)
            self.pending = None
            return self.answer or (False, "The user stopped the run.")

    def decide(self, id: str, ok: bool, why: str) -> bool:
        with self.cond:
            if not self.pending or self.pending["id"] != id or self.answer is not None:
                return False
            self.answer = (ok, "" if ok else f"The user rejected this. {why}".strip())
            self.cond.notify_all()
            return True

    def start(self, agent: str, recipe: str, notes: str, effort: str) -> None:
        if agent not in AGENTS or effort not in EFFORTS:
            raise ValueError("Unknown agent or effort.")
        if not AGENTS[agent].available():
            raise ValueError(f"No API key is set for {agent}.")
        with self.cond:
            if self.running:
                raise ValueError("A run is already in progress.")
            self.box.start(recipe)
            self.events = []
            self.running = True
        request = f"Build {recipe} and fix it if it fails." + (f"\n\nNotes from the user: {notes}" if notes else "")
        threading.Thread(target=self._work, args=(agent, request, effort), daemon=True).start()

    def _work(self, agent: str, request: str, effort: str) -> None:
        try:
            AGENTS[agent].run(self.box, request, effort, self.max_turns)
        except Exception as e:
            traceback.print_exc()
            self.emit("error", f"{type(e).__name__}: {e}")
        finally:
            if self.box.stopped.is_set():
                self.emit("error", "Stopped.")
            # From BitBake's exit code, not from what the model claims.
            verdict = {
                True: ("passed", "Full build passed"),
                False: ("failed", "Full build failed"),
                None: ("unverified", "Not verified: no full build since the last edit"),
            }[self.box.verified]
            self.emit(*verdict)
            with self.cond:
                self.running = False

    def state(self, since: int) -> dict:
        with self.cond:
            since = since if 0 <= since <= len(self.events) else 0
            return {
                "from": since,
                "events": self.events[since : since + 2000],
                "running": self.running,
                "pending": self.pending,
                "layer": ", ".join(p.name for p in self.box.editable),
                "auto": self.box.auto,
                "agents": {k: {"model": a.MODEL, "ready": a.available()} for k, a in AGENTS.items()},
                "voice": voice.available(),
            }


def handler(session: Session, token: str, port: int):
    page = files("symonstik").joinpath("index.html").read_text("utf-8")
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status: int, body, kind: str = "application/json", **headers):
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            for name, value in headers.items():
                self.send_header(name.replace("_", "-"), value)
            self.end_headers()
            self.wfile.write(data)

        def allowed(self) -> bool:
            # The Host check blocks DNS rebinding; the token blocks other local users and sites.
            sent = self.headers.get("X-Token", "")
            if self.headers.get("Host") in hosts and hmac.compare_digest(sent.encode(), token.encode()):
                return True
            self.close_connection = True
            self.reply(403, {"error": "Open the exact link printed in the terminal."})
            return False

        def body(self, limit: int) -> bytes:
            size = int(self.headers.get("Content-Length") or 0)
            if not 0 <= size <= limit:
                self.close_connection = True
                raise ValueError("Request too large.")
            return self.rfile.read(size)

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/":
                nonce = secrets.token_urlsafe(16)
                policy = f"default-src 'none'; connect-src 'self'; style-src 'nonce-{nonce}'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'"
                return self.reply(200, page.replace("{{nonce}}", nonce), "text/html; charset=utf-8", Content_Security_Policy=policy)
            if url.path == "/api/state":
                if self.allowed():
                    since = parse_qs(url.query).get("since", ["0"])[0]
                    self.reply(200, session.state(int(since) if since.isdigit() else 0))
                return
            self.reply(404, {"error": "Not found"})

        def do_POST(self):
            if not self.allowed():
                return
            try:
                if self.path == "/api/transcribe":
                    if not voice.available():
                        raise ValueError("Voice isn't installed. Run: pip install '.[voice]'")
                    text = voice.transcribe(self.body(MAX_AUDIO))
                    return self.reply(200, {"text": text, "engine": voice.engine})
                data = json.loads(self.body(1_000_000) or b"{}")
                if self.path == "/api/run":
                    session.start(data["agent"], data["recipe"].strip(), data.get("notes", "").strip(), data["effort"])
                elif self.path == "/api/decide":
                    if not session.decide(data["id"], data["ok"] is True, str(data.get("why", ""))):
                        raise ValueError("That request is no longer waiting.")
                elif self.path == "/api/stop":
                    session.box.stop()
                else:
                    return self.reply(404, {"error": "Not found"})
                self.reply(200, {"ok": True})
            except (ValueError, KeyError, AttributeError, TypeError) as e:
                self.reply(400, {"error": str(e) or "Bad request"})
            except Exception as e:
                traceback.print_exc()
                self.reply(500, {"error": f"{type(e).__name__}: {e}"})

    return Handler


def main() -> None:
    p = argparse.ArgumentParser(prog="symonstik", description=__doc__)
    p.add_argument("--layer", action="append", required=True, help="a layer the agent may edit; repeat for more")
    p.add_argument("--port", type=int, default=4100)
    p.add_argument("--max-turns", type=int, default=200)
    p.add_argument("--auto", action="store_true", help="apply edits without asking (needs a clean git tree)")
    args = p.parse_args()

    if not any(a.available() for a in AGENTS.values()):
        raise SystemExit("Set ANTHROPIC_API_KEY for Claude, or OPENAI_API_KEY / GATEWAY_KEY for Astra.")
    print("Reading layer configuration...", flush=True)
    session = Session(args.layer, args.auto, args.max_turns)
    token = secrets.token_urlsafe(24)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler(session, token, args.port))
    server.daemon_threads = True
    print(f"Open http://127.0.0.1:{args.port}/#{token}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        session.box.stop()


if __name__ == "__main__":
    main()
