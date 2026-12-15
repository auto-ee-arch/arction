"""Siemens Polarion REST v1 ALM provider (Lucene query + idempotent trace comments)."""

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
    escape_lucene,
    format_trace_comment,
    parse_asil_or_none,
)
from arction.connectors.http import build_auth_headers, request_with_retry, validate_endpoint_url

_MAX_PAGES = 200
_BATCH_SIZE = 50


class PolarionProvider:
    """Siemens Polarion REST API v1 connector."""

    provider_name = "polarion"

    def __init__(
        self,
        *,
        base_url: str,
        project: str,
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
        self.req_id_field = req_id_field or "id"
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

    def _build_query(self, req_ids: Sequence[str]) -> str:
        terms = " OR ".join(escape_lucene(rid) for rid in sorted(set(req_ids)))
        return f"{escape_lucene(self.req_id_field)}:({terms})"

    def fetch(self, req_ids: Sequence[str]) -> dict[str, AlmRequirement]:
        if not req_ids:
            return {}
        unique_ids = sorted(set(req_ids))
        found: dict[str, AlmRequirement] = {}
        safe_proj = quote(self.project, safe="")
        with self._client() as client:
            for offset in range(0, len(unique_ids), _BATCH_SIZE):
                batch = unique_ids[offset : offset + _BATCH_SIZE]
                query = self._build_query(batch)
                page_num = 1
                while page_num <= _MAX_PAGES:
                    resp = request_with_retry(
                        client,
                        "GET",
                        f"/polarion/rest/v1/projects/{safe_proj}/workitems",
                        params={"query": query, "page[size]": 100, "page[number]": page_num},
                    )
                    body: dict[str, Any] = resp.json()
                    items = body.get("data", [])
                    for item in items:
                        attrs: dict[str, Any] = item.get("attributes", {}) or {}
                        wi_id = str(attrs.get("id") or str(item.get("id", "")).split("/")[-1])
                        req_id = str(attrs.get(self.req_id_field) or wi_id)
                        desc_obj = attrs.get("description")
                        desc = (
                            str(desc_obj.get("value", ""))
                            if isinstance(desc_obj, dict)
                            else str(desc_obj or "")
                        )
                        found[req_id] = AlmRequirement(
                            req_id=req_id,
                            alm_key=wi_id,
                            title=str(attrs.get("title") or req_id),
                            description=desc,
                            status=str(attrs.get("status") or ""),
                            asil=parse_asil_or_none(attrs.get(self.asil_field)),
                            url=(
                                f"{self.base_url}/polarion/#/project/{self.project}"
                                f"/workitem?id={wi_id}"
                            ),
                        )
                    next_link = (body.get("links") or {}).get("next")
                    if not items or not next_link:
                        break
                    page_num += 1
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
                wi_id = link.alm_key or (alm_req.alm_key if alm_req else None)
                if not wi_id:
                    skipped.append(link.req_id)
                    continue
                safe_proj = quote(self.project, safe="")
                safe_wi = quote(str(wi_id), safe="")
                comments_url = (
                    f"/polarion/rest/v1/projects/{safe_proj}/workitems/{safe_wi}/comments"
                )
                already = False
                c_page = 1
                while True:
                    comments_resp = request_with_retry(
                        client,
                        "GET",
                        comments_url,
                        params={"page[size]": 100, "page[number]": c_page} if c_page > 1 else None,
                    )
                    c_body: dict[str, Any] = comments_resp.json()
                    existing = c_body.get("data", [])
                    if any(
                        marker in str((c.get("attributes") or {}).get("text", ""))
                        for c in existing
                    ):
                        already = True
                        break
                    if not existing or not (c_body.get("links") or {}).get("next"):
                        break
                    c_page += 1
                if not already:
                    request_with_retry(
                        client,
                        "POST",
                        comments_url,
                        json={
                            "data": [
                                {
                                    "type": "workitem_comments",
                                    "attributes": {
                                        "text": {
                                            "type": "text/plain",
                                            "value": format_trace_comment(baseline, link),
                                        }
                                    },
                                }
                            ]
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
