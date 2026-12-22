"""Stdio MCP bridge: Claude Code / Codex spawn this; it forwards JSON-RPC to the
running terminal engine's POST /mcp. Env: TT_MCP_URL (http://127.0.0.1:PORT/mcp),
TT_MCP_TOKEN (generated in the AI panel). Token is read from env only, never logged.
"""
import json
import os
import sys
import urllib.request


def main() -> None:
    url = os.environ.get("TT_MCP_URL", "")
    token = os.environ.get("TT_MCP_TOKEN", "")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not url or not token:
            resp = {"jsonrpc": "2.0", "id": msg.get("id"),
                    "error": {"code": -32000, "message": "TT_MCP_URL/TT_MCP_TOKEN not set (AI panel > Connect)"}}
        else:
            req = urllib.request.Request(url, data=json.dumps(msg).encode(), method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "Authorization": f"Bearer {token}",
                                                  "X-MCP-Client": "stdio-bridge"})
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    resp = json.loads(r.read() or b"null")
            except Exception as e:  # noqa: BLE001
                resp = {"jsonrpc": "2.0", "id": msg.get("id"),
                        "error": {"code": -32000, "message": f"terminal unreachable: {type(e).__name__}"}}
        if resp is not None and msg.get("id") is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
