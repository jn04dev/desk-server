"""Zero-dependency HTTP keep-alive client for ATHENA Fast Index v1 (127.0.0.1:8765).

Allows multi-query Code Mode Python scripts to chain 10-20 lookups at 0.1-2 ms each
over a single persistent loopback TCP socket. Python 3.9+ stdlib only.
"""
from __future__ import annotations

import http.client
import json
import os
from typing import Any, Dict, Optional
from urllib.parse import urlencode


class AthenaClient:
    """Persistent HTTP/1.1 keep-alive client locked to 127.0.0.1 loopback."""

    def __init__(self, port: Optional[int] = None, timeout: float = 3.0) -> None:
        env_port = os.environ.get("ATHENA_PORT") or os.environ.get("DESK_V2_PORT")
        resolved = port if port is not None else (int(env_port) if env_port and env_port.isdigit() else 8765)
        if resolved < 1 or resolved > 65535:
            raise ValueError(f"Invalid loopback port: {resolved}")
        self.port = resolved
        self.timeout = timeout
        self._conn: Optional[http.client.HTTPConnection] = None

    def _ensure_conn(self) -> http.client.HTTPConnection:
        if self._conn is None:
            self._conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=self.timeout)
        return self._conn

    def _get_json(self, path: str) -> Dict[str, Any]:
        headers = {
            "Host": f"127.0.0.1:{self.port}",
            "Accept": "application/json",
            "Connection": "keep-alive",
        }
        for attempt in range(2):
            conn = self._ensure_conn()
            try:
                conn.request("GET", path, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
                if resp.status >= 400:
                    try:
                        err_doc = json.loads(raw.decode("utf-8", errors="replace"))
                    except Exception:
                        err_doc = {"ok": False, "error": f"HTTP {resp.status}"}
                    err_doc.setdefault("http_status", resp.status)
                    return err_doc
                return json.loads(raw.decode("utf-8"))
            except (http.client.HTTPException, OSError):
                self.close()
                if attempt == 1:
                    raise
        return {"ok": False, "error": "Unreachable"}

    def status(self) -> Dict[str, Any]:
        return self._get_json("/api/athena/status")

    def brief(self) -> Dict[str, Any]:
        try:
            return self._get_json("/api/athena/brief")
        except (http.client.HTTPException, OSError):
            card_path = os.environ.get("ATHENA_START_CARD") or os.path.expanduser("~/.athena/start-card.json")
            with open(card_path, "r", encoding="utf-8") as fh:
                return json.load(fh)

    def recall(
        self,
        q: str = "",
        entity: Optional[str] = None,
        detail: str = "compact",
        include_history: bool = False,
    ) -> Dict[str, Any]:
        params: Dict[str, str] = {}
        if q:
            params["q"] = q
        if entity:
            params["entity"] = entity
        if detail == "full":
            params["detail"] = "full"
        if include_history:
            params["include_history"] = "1"
        qs = urlencode(params)
        return self._get_json(f"/api/athena/recall?{qs}" if qs else "/api/athena/recall")

    def open(self, handle: str, lines: int = 60) -> Dict[str, Any]:
        qs = urlencode({"handle": handle, "lines": str(max(1, min(60, int(lines))))})
        return self._get_json(f"/api/athena/open?{qs}")

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def __enter__(self) -> "AthenaClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


_DEFAULT_CLIENT: Optional[AthenaClient] = None


def _client() -> AthenaClient:
    global _DEFAULT_CLIENT
    if _DEFAULT_CLIENT is None:
        _DEFAULT_CLIENT = AthenaClient()
    return _DEFAULT_CLIENT


def status() -> Dict[str, Any]:
    return _client().status()


def brief() -> Dict[str, Any]:
    return _client().brief()


def recall(
    q: str = "",
    entity: Optional[str] = None,
    detail: str = "compact",
    include_history: bool = False,
) -> Dict[str, Any]:
    return _client().recall(q=q, entity=entity, detail=detail, include_history=include_history)


def open_handle(handle: str, lines: int = 60) -> Dict[str, Any]:
    return _client().open(handle=handle, lines=lines)
