"""Jira Cloud (REST v3 `/search/jql`) and Data Center (REST v2 `/search`) ALM provider."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal
from urllib.parse import quote

import httpx

from arction.connectors.alm.base import (
    AlmRequirement,
    BaselineInfo,
    PushReport,
    TraceLink,
    escape_jql,
    format_trace_comment,
    parse_asil_or_none,
)
from arction.connectors.http import build_auth_headers, request_with_retry, validate_endpoint_url

_MAX_PAGES = 200
_BATCH_SIZE = 50


def _extract_adf_text(node: Any) -> str:
    """Recursively extract plain text from a Jira Cloud v3 Atlassian Document Format node."""
    if isinstance(node, str):
        return node
    if isinstance(node, dict):
        if node.get("type") == "text" and isinstance(node.get("text"), str):
            return str(node["text"])
        content = node.get("content")
        if isinstance(content, list):
            parts = [_extract_adf_text(child) for child in content]
            sep = "\n" if node.get("type") in {"doc", "bulletList", "orderedList"} else ""
            return sep.join(p for p in parts if p)
    elif isinstance(node, list):
        return "\n".join(p for p in (_extract_adf_text(c) for c in node) if p)
    return ""


class JiraProvider:
    """Jira Cloud v3 (`/rest/api/3/search/jql`) and Data Center v2 (`/rest/api/2/search`)."""

    provider_name = "jira"

    def __init__(
        self,
        *,
        base_url: str,
        project: str | None = None,
        api_version: Literal["cloud_v3", "dc_v2"] = "cloud_v3",
        token_env: str = "ARCTION_ALM_TOKEN",
        user_env: str | None = "ARCTION_ALM_USER",
        req_id_field: str | None = None,
        asil_field: str | None = None,
        timeout_s: float = 30.0,
    ) -> None:
        self.base_url = validate_endpoint_url(base_url)
        self.project = project
        self.api_version = api_version
        self.token_env = token_env
        self.user_env = user_env
        self.req_id_field = req_id_field
        self.asil_field = asil_field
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

    def _build_jql(self, req_ids: Sequence[str]) -> str:
        quoted = ", ".join(f'"{escape_jql(rid)}"' for rid in sorted(set(req_ids)))
        if self.req_id_field:
            field_expr = f'"{escape_jql(self.req_id_field)}" in ({quoted})'
        else:
            field_expr = f"key in ({quoted})"
        if self.project:
            return f'project = "{escape_jql(self.project)}" AND {field_expr}'
        return field_expr

    def _parse_issue(self, issue: dict[str, Any]) -> AlmRequirement:
        key = str(issue.get("key", ""))
        fields: dict[str, Any] = issue.get("fields", {}) or {}
        req_id = (
            str(fields.get(self.req_id_field) or key) if self.req_id_field else key
        )
        title = str(fields.get("summary") or req_id)
        raw_desc = fields.get("description")
        desc = raw_desc if isinstance(raw_desc, str) else _extract_adf_text(raw_desc)
        status_obj = fields.get("status")
        status = (
            str(status_obj.get("name", ""))
            if isinstance(status_obj, dict)
            else str(status_obj or "")
        )
        raw_asil = fields.get(self.asil_field) if self.asil_field else None
        if isinstance(raw_asil, dict):
            raw_asil = raw_asil.get("value") or raw_asil.get("name")
        return AlmRequirement(
            req_id=req_id,
            alm_key=key,
            title=title,
            description=desc,
            status=status,
            asil=parse_asil_or_none(raw_asil),
            url=f"{self.base_url}/browse/{key}",
        )

    def _fetch_jql(
        self,
        client: httpx.Client,
        jql: str,
        fields_list: list[str],
    ) -> dict[str, AlmRequirement]:
        found: dict[str, AlmRequirement] = {}
        if self.api_version == "cloud_v3":
            next_token: str | None = None
            for _ in range(_MAX_PAGES):
                payload: dict[str, Any] = {
                    "jql": jql,
                    "fields": fields_list,
                    "maxResults": 100,
                }
                if next_token:
                    payload["nextPageToken"] = next_token
                resp = request_with_retry(
                    client,
                    "POST",
                    "/rest/api/3/search/jql",
                    retry_non_idempotent=True,
                    json=payload,
                )
                data: dict[str, Any] = resp.json()
                for issue in data.get("issues", []):
                    req = self._parse_issue(issue)
                    found[req.req_id] = req
                if data.get("isLast", True) or not data.get("nextPageToken"):
                    break
                next_token = str(data["nextPageToken"])
        else:
            start_at = 0
            for _ in range(_MAX_PAGES):
                resp = request_with_retry(
                    client,
                    "POST",
                    "/rest/api/2/search",
                    retry_non_idempotent=True,
                    json={
                        "jql": jql,
                        "fields": fields_list,
                        "startAt": start_at,
                        "maxResults": 100,
                    },
                )
                data = resp.json()
                issues = data.get("issues", [])
                for issue in issues:
                    req = self._parse_issue(issue)
                    found[req.req_id] = req
                start_at += len(issues)
                total = int(data.get("total", len(issues)))
                if not issues or start_at >= total:
                    break
        return found

    def fetch(self, req_ids: Sequence[str]) -> dict[str, AlmRequirement]:
        if not req_ids:
            return {}
        unique_ids = sorted(set(req_ids))
        fields_list = ["summary", "description", "status"]
        if self.req_id_field:
            fields_list.append(self.req_id_field)
        if self.asil_field:
            fields_list.append(self.asil_field)

        found: dict[str, AlmRequirement] = {}
        with self._client() as client:
            for offset in range(0, len(unique_ids), _BATCH_SIZE):
                batch = unique_ids[offset : offset + _BATCH_SIZE]
                jql = self._build_jql(batch)
                try:
                    found.update(self._fetch_jql(client, jql, fields_list))
                except httpx.HTTPStatusError as exc:
                    # Jira rejects `key in (...)` with HTTP 400 if any single key does not exist;
                    # fall back to individual issue lookups so missing IDs surface cleanly as
                    # ALM-001.
                    if exc.response.status_code != 400 or self.req_id_field is not None:
                        raise
                    api_prefix = "/rest/api/3" if self.api_version == "cloud_v3" else "/rest/api/2"
                    for rid in batch:
                        try:
                            resp = request_with_retry(
                                client,
                                "GET",
                                f"{api_prefix}/issue/{quote(rid, safe='')}",
                                params={"fields": ",".join(fields_list)},
                            )
                        except httpx.HTTPStatusError as single_exc:
                            if single_exc.response.status_code in {400, 404}:
                                continue
                            raise
                        req = self._parse_issue(resp.json())
                        found[req.req_id] = req
        return found

    def push_trace(
        self,
        baseline: BaselineInfo,
        links: Sequence[TraceLink],
    ) -> PushReport:
        api_prefix = "/rest/api/3" if self.api_version == "cloud_v3" else "/rest/api/2"
        fetched = self.fetch([ln.req_id for ln in links])
        updated: list[str] = []
        skipped: list[str] = []

        with self._client() as client:
            for link in sorted(links, key=lambda x: x.req_id):
                alm_req = fetched.get(link.req_id)
                issue_key = link.alm_key or (alm_req.alm_key if alm_req else None)
                if not issue_key:
                    skipped.append(link.req_id)
                    continue

                safe_key = quote(issue_key, safe="")

                # 1. Idempotent remote link keyed by globalId
                request_with_retry(
                    client,
                    "POST",
                    f"{api_prefix}/issue/{safe_key}/remotelink",
                    json={
                        "globalId": f"arction-baseline:{baseline.tag}",
                        "object": {
                            "url": baseline.release_url
                            or f"https://arction.local/baseline/{baseline.tag}",
                            "title": (
                                f"Arction Baseline {baseline.tag} ({baseline.commit_sha[:12]})"
                            ),
                        },
                    },
                )

                # 2. Trace summary comment (paginate all comments to skip duplicate markers)
                marker = f"arction-baseline:{baseline.tag}"
                already_posted = False
                c_start = 0
                while True:
                    comments_resp = request_with_retry(
                        client,
                        "GET",
                        f"{api_prefix}/issue/{safe_key}/comment",
                        params={"startAt": c_start, "maxResults": 100} if c_start > 0 else None,
                    )
                    c_data: dict[str, Any] = comments_resp.json()
                    existing_comments = c_data.get("comments", [])
                    if any(
                        marker in _extract_adf_text(c.get("body", ""))
                        or marker in str(c.get("body", ""))
                        for c in existing_comments
                    ):
                        already_posted = True
                        break
                    c_start += len(existing_comments)
                    c_total = int(c_data.get("total", len(existing_comments)))
                    if not existing_comments or c_start >= c_total:
                        break
                if not already_posted:
                    text = format_trace_comment(baseline, link)
                    body_payload: Any = (
                        {
                            "type": "doc",
                            "version": 1,
                            "content": [
                                {
                                    "type": "paragraph",
                                    "content": [{"type": "text", "text": text}],
                                }
                            ],
                        }
                        if self.api_version == "cloud_v3"
                        else text
                    )
                    request_with_retry(
                        client,
                        "POST",
                        f"{api_prefix}/issue/{safe_key}/comment",
                        json={"body": body_payload},
                    )
                updated.append(link.req_id)

        return PushReport(
            provider=self.provider_name,
            tag=baseline.tag,
            commit_sha=baseline.commit_sha,
            updated_count=len(updated),
            skipped_count=len(skipped),
            updated_reqs=sorted(updated),
            skipped_reqs=sorted(skipped),
        )
