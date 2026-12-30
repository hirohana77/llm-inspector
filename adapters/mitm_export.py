"""mitmproxy addon that forwards captured LLM HTTP exchanges to llm-inspector.

Usage (Windows PowerShell or WSL):
    mitmdump -s mitm_export.py

Optional environment variables:
    INSPECTOR_INGEST   Target ingest endpoint (default: http://127.0.0.1:8787/_inspector/api/ingest)
    LLM_HOSTS          Comma-separated host substrings to capture (e.g. "workbuddy,codebuddy,hunyuan")
    HARNESS_NAME       Override harness label shown in UI (e.g. "workbuddy")
    DISCOVERY          Set to "1" to print candidate API endpoints without needing exact LLM_HOSTS
"""

import json
import os
import urllib.request
from mitmproxy import http

INGEST_URL = os.environ.get("INSPECTOR_INGEST", "http://127.0.0.1:8787/_inspector/api/ingest")
HOST_FILTERS = [h.strip().lower() for h in os.environ.get("LLM_HOSTS", "").split(",") if h.strip()]
HARNESS_OVERRIDE = os.environ.get("HARNESS_NAME", "").strip()
DISCOVERY = os.environ.get("DISCOVERY", "1") == "1"

LLM_PATH_MARKERS = ("/chat/completions", "/v1/messages", "/messages", "/responses")
DISCOVERY_KEYWORDS = ("buddy", "chat", "completion", "message", "response", "llm", "model", "ai", "hunyuan", "deepseek", "copilot")


def _is_llm_flow(flow: http.HTTPFlow) -> bool:
    host = (flow.request.pretty_host or "").lower()
    path = (flow.request.path or "").split("?")[0].lower()

    if HOST_FILTERS:
        if not any(f in host for f in HOST_FILTERS):
            return False
        if flow.request.method != "POST":
            return False
        return True

    if flow.request.method == "POST" and any(path.endswith(m) for m in LLM_PATH_MARKERS):
        return True

    return False


def _push_to_inspector(payload: dict) -> None:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        INGEST_URL,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            print(f"[llm-inspector] pushed {payload.get('path')} -> HTTP {resp.status}")
    except Exception as e:
        print(f"[llm-inspector] push failed: {e}")


def response(flow: http.HTTPFlow) -> None:
    host = (flow.request.pretty_host or "").lower()
    path = (flow.request.path or "").split("?")[0]
    ctype = (flow.response.headers.get("content-type") or "").lower()

    if DISCOVERY and flow.request.method == "POST":
        hay = f"{host}{path.lower()}"
        if any(k in hay for k in DISCOVERY_KEYWORDS):
            print(f"[discover] {flow.request.method} {flow.request.pretty_url} | status={flow.response.status_code} | ctype={ctype}")

    if not _is_llm_flow(flow):
        return

    req_headers = {k.lower(): v for k, v in flow.request.headers.items()}
    res_headers = {k.lower(): v for k, v in flow.response.headers.items()}
    req_raw = flow.request.get_text(strict=False) or ""
    res_raw = flow.response.get_text(strict=False) or ""

    created_ms = int((flow.request.timestamp_start or 0) * 1000) or None
    total_ms = None
    if flow.request.timestamp_start and flow.response.timestamp_end:
        total_ms = max(0, int((flow.response.timestamp_end - flow.request.timestamp_start) * 1000))

    harness = HARNESS_OVERRIDE
    if not harness:
        if "workbuddy" in host or "codebuddy" in host:
            harness = "workbuddy"

    payload = {
        "createdAt": created_ms,
        "targetUrl": flow.request.pretty_url,
        "method": flow.request.method,
        "path": path,
        "harness": harness or None,
        "upstreamName": host,
        "status": flow.response.status_code,
        "totalMs": total_ms,
        "isSse": "text/event-stream" in ctype,
        "requestHeaders": req_headers,
        "requestRaw": req_raw,
        "responseHeaders": res_headers,
        "responseRaw": res_raw,
    }
    _push_to_inspector(payload)
