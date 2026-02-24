#!/usr/bin/env python3
import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

def _parse_floor(value: str) -> int:
    try:
        return int(value, 0)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid floor value: {value}") from exc

def _hex_wei(value: int) -> str:
    if value < 0:
        value = 0
    return hex(value)

def _extract_method_map(payload):
    method_by_id = {}
    if isinstance(payload, list):
        for item in payload:
            if isinstance(item, dict):
                req_id = item.get("id")
                method = item.get("method")
                if req_id is not None and method:
                    method_by_id[req_id] = method
    elif isinstance(payload, dict):
        req_id = payload.get("id")
        method = payload.get("method")
        if req_id is not None and method:
            method_by_id[req_id] = method
    return method_by_id

def _apply_floor(resp_obj, floor_wei: int, method_by_id):
    def maybe_adjust(item):
        if not isinstance(item, dict):
            return
        req_id = item.get("id")
        if req_id is None:
            return
        if method_by_id.get(req_id) != "eth_maxPriorityFeePerGas":
            return
        result = item.get("result")
        if not isinstance(result, str) or not result.startswith("0x"):
            return
        try:
            value = int(result, 16)
        except ValueError:
            return
        if value < floor_wei:
            item["result"] = _hex_wei(floor_wei)

    if isinstance(resp_obj, list):
        for item in resp_obj:
            maybe_adjust(item)
    else:
        maybe_adjust(resp_obj)

class ProxyHandler(BaseHTTPRequestHandler):
    server_version = "fee-floor-proxy/1.0"

    def do_POST(self):
        length = self.headers.get("Content-Length")
        if length is None:
            self.send_error(411, "Content-Length required")
            return
        try:
            body = self.rfile.read(int(length))
        except Exception:
            self.send_error(400, "Invalid request body")
            return

        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            self.send_error(400, "Invalid JSON")
            return

        method_by_id = _extract_method_map(payload)
        req = Request(self.server.upstream, data=body, headers={"Content-Type": "application/json"})
        try:
            with urlopen(req, timeout=self.server.timeout) as resp:
                resp_body = resp.read()
                status = resp.status
                headers = resp.headers
        except HTTPError as exc:
            self.send_error(exc.code, exc.reason)
            return
        except URLError as exc:
            self.send_error(502, f"Upstream error: {exc}")
            return

        try:
            resp_obj = json.loads(resp_body)
            _apply_floor(resp_obj, self.server.floor_wei, method_by_id)
            resp_body = json.dumps(resp_obj).encode("utf-8")
        except json.JSONDecodeError:
            pass

        self.send_response(status)
        self.send_header("Content-Type", headers.get_content_type() or "application/json")
        self.send_header("Content-Length", str(len(resp_body)))
        self.end_headers()
        self.wfile.write(resp_body)

    def log_message(self, fmt, *args):
        if self.server.quiet:
            return
        super().log_message(fmt, *args)

class FeeFloorProxy(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler, upstream, floor_wei, timeout, quiet):
        super().__init__(server_address, handler)
        self.upstream = upstream
        self.floor_wei = floor_wei
        self.timeout = timeout
        self.quiet = quiet


def main():
    parser = argparse.ArgumentParser(description="JSON-RPC fee floor proxy")
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8546)
    parser.add_argument("--upstream", required=True)
    parser.add_argument("--floor-wei", type=_parse_floor, required=True)
    parser.add_argument("--timeout", type=int, default=30)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    server = FeeFloorProxy((args.listen, args.port), ProxyHandler, args.upstream, args.floor_wei, args.timeout, args.quiet)
    print(f"Fee floor proxy listening on {args.listen}:{args.port}, upstream {args.upstream}, floor {args.floor_wei} wei")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
