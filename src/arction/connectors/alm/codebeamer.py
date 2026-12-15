"""Codebeamer REST v3 ALM provider (cbQL query + idempotent trace comments)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from urllib.parse import quote

import httpx

from arction.connectors.alm.base import (
    AlmRequirement,
    BaselineInfo,
    PushReport,
    TraceLink,
    escape_cbql,
    format_trace_comment,
    parse_asil_or_none,
)
from arction.connectors.http import build_auth_headers, request_with_retry, validate_endpoint_url

_MAX_PAGES = 200
_BATCH_SIZE = 50


class CodebeamerProvider:
    """Codebeamer REST API v3 connector."""

    provider_name = "codebeamer"

    def __init__(
        self,
        *,
        base_url: str,
        project: str | None = None,
        token_env: str = "ARCTION_ALM_TOKEN",
        user_env: str | None = None,
        req_id_field: str | None = None,
        asil_field: str | None = None,
        timeout_s: float = 30.0,
    ) -> None:
        self.base_url = validate_endpoint_url(base_url)
        self.project = project
        self.token_env = token_env
        self.user_env = user_env
        self.req_id_field = req_id_field or "name"
        self.asil_field = asil_field or "asil"
        self.timeout_s = timeout_s

    def _client(self) -> httpx.Client:
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            **build_auth_headers(
                token_env=self.token_env,
                user_env=self.user_env,
                required=True,
            ),
        }
        return httpx.Client(base_url=self.base_url, headers=headers, timeout=self.timeout_s)

    def _build_cbql(self, req_ids: Sequence[str]) -> str:
        vals = ", ".join(f"'{escape_cbql(rid)}'" for rid in sorted(set(req_ids)))
        clause = f"{escape_cbql(self.req_id_field)} IN ({vals})"
        if self.project:
            return f"project.name = '{escape_cbql(self.project)}' AND {clause}"
        return clause

    def _extract_custom(self, item: dict[str, Any], field_name: str) -> Any:
        if field_name in item:
            return item[field_name]
        for cf in item.get("customFields", []):
            if isinstance(cf, dict) and cf.get("name") == field_name:
                val = cf.get("value")
                if isinstance(val, list) and val:
                    first = val[0]
                    return first.get("name") if isinstance(first, dict) else first
                return val
        return None

    def fetch(self, req_ids: Sequence[str]) -> dict[str, AlmRequirement]:
        if not req_ids:
            return {}
        unique_ids = sorted(set(req_ids))
        found: dict[str, AlmRequirement] = {}
        with self._client() as client:
            for offset in range(0, len(unique_ids), _BATCH_SIZE):
                batch = unique_ids[offset : offset + _BATCH_SIZE]
                cbql = self._build_cbql(batch)
                page = 1
                while page <= _MAX_PAGES:
                    resp = request_with_retry(
                        client,
                        "POST",
                        "/api/v3/items/query",
                        retry_non_idempotent=True,
                        json={"queryString": cbql, "page": page, "pageSize": 100},
                    )
                    data: dict[str, Any] = resp.json()
                    items = data.get("items", [])
                    for item in items:
                        item_id = str(item.get("id", ""))
                        raw_req_id = self._extract_custom(item, self.req_id_field) or item_id
                        req_id = str(raw_req_id)
                        status_obj = item.get("status")
                        status = (
                            str(status_obj.get("name", ""))
                            if isinstance(status_obj, dict)
                            else str(status_obj or "")
                        )
                        asil_val = self._extract_custom(item, self.asil_field)
                        found[req_id] = AlmRequirement(
                            req_id=req_id,
                            alm_key=item_id,
                            title=str(item.get("summary") or item.get("name") or req_id),
                            description=str(item.get("description") or ""),
                            status=status,
                            asil=parse_asil_or_none(asil_val),
                            url=f"{self.base_url}/item/{item_id}",
                        )
                    total = int(data.get("total", len(items)))
                    if not items or page * 100 >= total:
                        break
                    page += 1
        return found

    def push_trace(
        self,
        baseline: BaselineInfo,
        links: Sequence[TraceLink],
    ) -> PushReport:
        fetched = self.fetch([ln.req_id for ln in links])
        updated: list[str] = []
        skipped: list[str] = []
        marker = f"arction-baseline:{baseline.tag}"

        with self._client() as client:
            for link in sorted(links, key=lambda x: x.req_id):
                alm_req = fetched.get(link.req_id)
                item_id = link.alm_key or (alm_req.alm_key if alm_req else None)
                if not item_id:
                    skipped.append(link.req_id)
                    continue
                safe_item = quote(str(item_id), safe="")
                comments_resp = request_with_retry(
                    client, "GET", f"/api/v3/items/{safe_item}/comments"
                )
                existing = comments_resp.json()
                already = isinstance(existing, list) and any(
                    marker in str(c.get("comment", "")) for c in existing
                )
                if not already:
                    request_with_retry(
                        client,
                        "POST",
                        f"/api/v3/items/{safe_item}/comments",
                        json={
                            "comment": format_trace_comment(baseline, link),
                            "commentFormat": "PlainText",
                        },
                    )
                    updated.append(link.req_id)
                else:
                    skipped.append(link.req_id)

        return PushReport(
            provider=self.provider_name,
            tag=baseline.tag,
            commit_sha=baseline.commit_sha,
            updated_count=len(updated),
            skipped_count=len(skipped),
            updated_reqs=sorted(updated),
            skipped_reqs=sorted(skipped),
        )
