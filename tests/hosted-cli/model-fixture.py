import json
import pathlib
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROMPT = "terminal-loopback-request"
REPLY = "terminal-loopback-file-written"
TOOL_CALL = "call_fixture_write"
CONTENTS = 'print("terminal-coding-workflow-ok")\n'
root = pathlib.Path(sys.argv[1])
project = root / "project"
target = project / "result.py"


class ModelFixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = body.get("messages", [])
        tools = [item.get("function", {}) for item in body.get("tools", [])]
        write = next((item for item in tools if item.get("name") == "write"), None)
        if any(message.get("tool_call_id") == TOOL_CALL for message in messages):
            if not target.exists() or target.read_text() != CONTENTS:
                self.send_error(422, "OpenCode did not write the expected file")
                return
            (root / "edit-confirmed").touch()
            self.respond([({"role": "assistant", "content": REPLY}, None), ({}, "stop")])
            return

        if write is not None and PROMPT in json.dumps(messages):
            (root / "request-started").touch()
            deadline = time.monotonic() + 55
            while not (root / "allow-stream").exists():
                if time.monotonic() >= deadline:
                    self.send_error(504)
                    return
                time.sleep(0.1)
            tool = {
                "index": 0,
                "id": TOOL_CALL,
                "type": "function",
                "function": {
                    "name": write["name"],
                    "arguments": json.dumps({"path": "result.py", "content": CONTENTS}),
                },
            }
            self.respond([({"role": "assistant", "tool_calls": [tool]}, None), ({}, "tool_calls")])
            return

        self.respond([({"role": "assistant", "content": "Fixture title"}, None), ({}, "stop")])

    def respond(self, chunks):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, finish in chunks:
            chunk = {
                "id": "fixture",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "terminal-fixture",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
            self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


with ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture) as server:
    config = root / "model.json"
    config.write_text(json.dumps({
        "model": "fixture/terminal-fixture",
        "small_model": "fixture/terminal-fixture",
        "enabled_providers": ["fixture"],
        "permissions": [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "edit", "resource": "result.py", "effect": "allow"},
        ],
        "providers": {"fixture": {
            "name": "Loopback fixture",
            "env": ["TERMINAL_FIXTURE_API_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1"},
            "models": {"terminal-fixture": {"name": "Terminal fixture"}},
        }},
    }))
    print("Fixture ready", flush=True)
    server.serve_forever()
