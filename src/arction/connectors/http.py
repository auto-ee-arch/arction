"""Shared httpx helper with retry/backoff on 429/5xx and env-based authentication."""

from __future__ import annotations

import base64
import os
import time
from typing import Any

import httpx

RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({429, 500, 502, 503, 504})


def build_auth_headers(
    *,
    token_env: str | None = None,
    user_env: str | None = None,
    required: bool = False,
) -> dict[str, str]:
    """Build Authorization header from env vars (never embeds or logs secret values)."""
    token = os.environ.get(token_env, "").strip() if token_env else ""
    if not token:
        if required:
            raise RuntimeError(
                f"Missing required authentication token in environment variable '{token_env}'"
            )
        return {}
    user = os.environ.get(user_env, "").strip() if user_env else ""
    if user:
        encoded = base64.b64encode(f"{user}:{token}".encode()).decode("ascii")
        return {"Authorization": f"Basic {encoded}"}
    return {"Authorization": f"Bearer {token}"}


def request_with_retry(
    client: httpx.Client,
    method: str,
    url: str,
    *,
    max_retries: int = 3,
    backoff_base_s: float = 0.25,
    **kwargs: Any,
) -> httpx.Response:
    """Execute an HTTP request with bounded retries on 429 / 5xx and transient network errors."""
    last_exc: Exception | None = None
    for attempt in range(max_retries + 1):
        try:
            resp = client.request(method, url, **kwargs)
            if resp.status_code not in RETRYABLE_STATUS_CODES or attempt == max_retries:
                resp.raise_for_status()
                return resp
            retry_after = resp.headers.get("Retry-After")
            delay = (
                float(retry_after)
                if retry_after and retry_after.isdigit()
                else backoff_base_s * (2**attempt)
            )
            time.sleep(min(delay, 5.0))
        except httpx.TransportError as exc:
            last_exc = exc
            if attempt == max_retries:
                raise
            time.sleep(min(backoff_base_s * (2**attempt), 5.0))
    assert last_exc is not None
    raise last_exc
