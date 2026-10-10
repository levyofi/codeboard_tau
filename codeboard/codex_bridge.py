#!/usr/bin/env python3
"""
Codex OpenAI-Compatible Bridge Server
Exposes an OpenAI /v1/chat/completions endpoint that routes requests to the local OpenAI Codex CLI.
Runs on 0.0.0.0:11435.
"""

import http.server
import json
import os
import subprocess
import tempfile
import time
from socketserver import ThreadingMixIn

PORT = 11435
CODEX_BIN = os.path.expanduser("~/.local/bin/codex")
if not os.path.exists(CODEX_BIN):
    CODEX_BIN = "/home/ofir/.local/bin/codex"


def run_codex(prompt_text):
    """Executes prompt via codex exec and returns the assistant's reply."""
    with tempfile.NamedTemporaryFile("w+", delete=False, suffix=".txt") as out_f:
        out_path = out_f.name

    try:
        cmd = [
            CODEX_BIN,
            "exec",
            "--ephemeral",
            "--skip-git-repo-check",
            "-o", out_path,
            "-"
        ]
        proc = subprocess.run(
            cmd,
            input=prompt_text,
            text=True,
            capture_output=True,
            timeout=120
        )
        if proc.returncode != 0:
            print(f"[Codex Bridge] Warning: codex exited with code {proc.returncode}")
            print(f"[Codex Bridge] stderr: {proc.stderr[:300]}")

        reply = ""
        if os.path.exists(out_path):
            with open(out_path, "r", encoding="utf-8", errors="replace") as f:
                reply = f.read().strip()

        if not reply and proc.stdout:
            # Fallback to stdout if file was empty
            reply = proc.stdout.strip()

        return reply
    finally:
        if os.path.exists(out_path):
            try:
                os.remove(out_path)
            except Exception:
                pass


class ThreadedHTTPServer(ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class CodexHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Concise logging
        print(f"[Codex Bridge] {self.command} {self.path} - {args[0] if args else ''}")

    def do_GET(self):
        if self.path in ("/healthz", "/readyz", "/"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "status": "ok",
                "provider": "codex",
                "codex_bin": CODEX_BIN
            }).encode("utf-8"))
        elif self.path in ("/api/tags", "/v1/models"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "models": [{"name": "codex", "model": "codex"}]
            }).encode("utf-8"))
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_response(404)
            self.end_headers()
            return

        try:
            content_length = int(self.headers.get("Content-Length", 0))
            body_bytes = self.rfile.read(content_length)
            body = json.loads(body_bytes.decode("utf-8"))
        except Exception as e:
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": f"Invalid JSON body: {str(e)}"}).encode("utf-8"))
            return

        messages = body.get("messages", [])
        system_prompts = []
        conversation_turns = []

        for m in messages:
            role = m.get("role", "")
            content = m.get("content", "")
            if role == "system":
                system_prompts.append(content)
            elif role == "user":
                conversation_turns.append(f"User:\n{content}")
            elif role == "assistant":
                conversation_turns.append(f"Assistant:\n{content}")

        # Assemble unified prompt for Codex
        prompt_parts = []
        if system_prompts:
            prompt_parts.append("### SYSTEM INSTRUCTIONS ###\n" + "\n\n".join(system_prompts))
        if conversation_turns:
            prompt_parts.append("### CONVERSATION / REQUEST ###\n" + "\n\n".join(conversation_turns))

        full_prompt = "\n\n".join(prompt_parts)

        start_time = time.time()
        reply = run_codex(full_prompt)
        duration = round(time.time() - start_time, 2)
        print(f"[Codex Bridge] Generated response in {duration}s ({len(reply)} chars)")

        response_payload = {
            "id": f"chatcmpl-codex-{int(time.time())}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": "codex",
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": reply
                    },
                    "finish_reason": "stop"
                }
            ],
            "usage": {
                "prompt_tokens": len(full_prompt) // 4,
                "completion_tokens": len(reply) // 4,
                "total_tokens": (len(full_prompt) + len(reply)) // 4
            }
        }

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(response_payload).encode("utf-8"))


if __name__ == "__main__":
    print(f"[Codex Bridge] Starting on 0.0.0.0:{PORT}...")
    server = ThreadedHTTPServer(("0.0.0.0", PORT), CodexHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Codex Bridge] Shutting down...")
        server.server_close()
