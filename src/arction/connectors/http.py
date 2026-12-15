"""Shared httpx helper with URL validation, retry/backoff, and env-based authentication."""

from __future__ import annotations

import base64
import os
import time
from typing import Any
from urllib.parse import urlsplit

import httpx

RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({429, 500, 502, 503, 504})
IDEMPOTENT_METHODS: frozenset[str] = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})
_LOCAL_HOSTS: frozenset[str] = frozenset({"localhost", "127.0.0.1", "::1"})


def validate_endpoint_url(url: str, *, allow_http_local: bool = True) -> str:
    """Validate an external connector base URL to prevent credential leakage over cleartext HTTP."""
    cleaned = url.strip().rstrip("/")
    parsed = urlsplit(cleaned)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    if scheme not in {"https", "http"} or not host:
        raise ValueError(f"Invalid connector endpoint URL: '{url}' (expected https://...)")
    if parsed.username or parsed.password:
        raise ValueError(
            "Connector endpoint URL must not embed credentials; use environment variables instead."
        )
    if scheme == "http" and not (allow_http_local and host in _LOCAL_HOSTS):
        raise ValueError(
            f"Refusing insecure plaintext HTTP endpoint '{url}'. Use HTTPS for remote servers."
        )
    return cleaned


def is_same_origin(base_url: str, target_url: str) -> bool:
    """Return True if target_url is relative or shares scheme, host, and port with base_url."""
    target = urlsplit(target_url)
    if not target.scheme and not target.netloc:
        return True
    base = urlsplit(base_url)
    base_port = base.port or (443 if base.scheme.lower() == "https" else 80)
    target_port = target.port or (443 if target.scheme.lower() == "https" else 80)
    return (
        base.scheme.lower() == target.scheme.lower()
        and (base.hostname or "").lower() == (target.hostname or "").lower()
        and base_port == target_port
    )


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
    retry_non_idempotent: bool = False,
    **kwargs: Any,
) -> httpx.Response:
    """Execute an HTTP request with bounded retries on 429 and idempotent 5xx/transport errors."""
    method_upper = method.upper()
    allow_transient_retry = retry_non_idempotent or method_upper in IDEMPOTENT_METHODS
    last_exc: Exception | None = None
    for attempt in range(max_retries + 1):
        try:
            resp = client.request(method, url, **kwargs)
            is_retryable_status = resp.status_code == 429 or (
                allow_transient_retry and resp.status_code in RETRYABLE_STATUS_CODES
            )
            if not is_retryable_status or attempt == max_retries:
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
            if not allow_transient_retry or attempt == max_retries:
                raise
            time.sleep(min(backoff_base_s * (2**attempt), 5.0))
    assert last_exc is not None
    raise last_exc
