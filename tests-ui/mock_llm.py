# Mock OpenAI-compatible server for UI tests: scripted tool calls, then a final answer.
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
STEP = {"n": 0}
def reply(body):
    msgs = body["messages"]; n = sum(1 for m in msgs if m["role"] == "tool")
    if n == 0:
        calls = [("analyze", {"symbol": "XAUUSD", "timeframe": "60", "kind": "sr_levels"})]
    elif n == 1:
        calls = [("chart_draw", {"kind": "hline", "points": [{"price": 2800.0}], "text": "test level"})]
    elif n == 2:
        calls = [("propose_trade", {"symbol": "XAUUSD", "side": "buy", "order_type": "market", "sl": 2790.0, "tp": 2900.0, "rationale": "mock"})]
    else:
        return {"choices": [{"finish_reason": "stop", "message": {"content": "শেষ: একটা proposal দেখানো হলো।"}}], "usage": {"prompt_tokens": 10, "completion_tokens": 5}}
    return {"choices": [{"finish_reason": "tool_calls", "message": {"content": None, "tool_calls": [
        {"id": f"c{n}", "type": "function", "function": {"name": c, "arguments": json.dumps(a)}} for c, a in calls]}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5}}
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        out = json.dumps(reply(body)).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(out))); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
HTTPServer(("127.0.0.1", 8080), H).serve_forever()
