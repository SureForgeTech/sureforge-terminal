import json
import pathlib
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROMPT = 'terminal-loopback-request'
REPLY = 'terminal-loopback-response'

class ModelFixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        content = REPLY if PROMPT in json.dumps(body.get('messages')) else 'Fixture title'
        if content == REPLY:
            (root / "request-started").touch()
            deadline = time.monotonic() + 45
            while not (root / "allow-stream").exists():
                if time.monotonic() >= deadline:
                    self.send_error(504)
                    return
                time.sleep(0.1)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for delta, finish in [({'role': 'assistant', 'content': content}, None), ({}, 'stop')]:
            chunk = dict(id='fixture', object='chat.completion.chunk', created=0, model='terminal-fixture', choices=[dict(index=0, delta=delta, finish_reason=finish)])
            self.wfile.write(b'data: ' + json.dumps(chunk).encode() + b'\n\n')
        self.wfile.write(b'data: [DONE]\n\n')

root = pathlib.Path(sys.argv[1]).parent

with ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture) as server:
    config = pathlib.Path(sys.argv[1])
    config.write_text(json.dumps(dict(
        model='fixture/terminal-fixture',
        small_model='fixture/terminal-fixture',
        enabled_providers=['fixture'],
        providers={'fixture': {
            'name':'Loopback fixture',
            'env':['TERMINAL_FIXTURE_API_KEY'],
            'package':'@opencode/ai/providers/openai-compatible',
            'settings':{'baseURL':f'http://127.0.0.1:{server.server_port}/v1'},
            'models':{'terminal-fixture':{'name':'Terminal fixture'}},
        }},
    )))
    print("Fixture ready", flush=True)
    server.serve_forever()
