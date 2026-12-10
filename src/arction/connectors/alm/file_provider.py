"""Offline file-backed ALM provider for air-gapped CI, tests, and local verification."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

from arction.connectors.alm.base import (
    AlmRequirement,
    BaselineInfo,
    PushReport,
    TraceLink,
    format_trace_comment,
    parse_asil_or_none,
)

_TAG_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]")


class FileAlmProvider:
    """Offline ALM provider reading a local JSON/YAML requirement export file."""

    provider_name = "file"

    def __init__(self, file_path: Path, *, push_out_dir: Path | None = None) -> None:
        self.file_path = file_path
        self.push_out_dir = push_out_dir or file_path.parent

    def _load_records(self) -> list[dict[str, Any]]:
        if not self.file_path.is_file():
            raise FileNotFoundError(f"ALM file fixture not found: {self.file_path}")
        if self.file_path.suffix.lower() == ".json":
            raw = json.loads(self.file_path.read_text(encoding="utf-8"))
        else:
            yaml = YAML(typ="safe")
            raw = yaml.load(self.file_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            items = raw.get("requirements", [])
            return list(items) if isinstance(items, list) else []
        if isinstance(raw, list):
            return list(raw)
        return []

    def fetch(self, req_ids: Sequence[str]) -> dict[str, AlmRequirement]:
        wanted = set(req_ids)
        found: dict[str, AlmRequirement] = {}
        for rec in self._load_records():
            if not isinstance(rec, dict):
                continue
            rid = str(rec.get("req_id") or rec.get("id") or "")
            if not rid or (wanted and rid not in wanted):
                continue
            found[rid] = AlmRequirement(
                req_id=rid,
                alm_key=str(rec.get("alm_key") or rid),
                title=str(rec.get("title") or rid),
                description=str(rec.get("description") or ""),
                status=str(rec.get("status") or "Approved"),
                asil=parse_asil_or_none(rec.get("asil")),
                url=str(rec.get("url") or f"file://{self.file_path.name}#{rid}"),
            )
        return found

    def push_trace(
        self,
        baseline: BaselineInfo,
        links: Sequence[TraceLink],
    ) -> PushReport:
        fetched = self.fetch([ln.req_id for ln in links])
        updated: list[str] = []
        skipped: list[str] = []
        records: list[dict[str, Any]] = []

        for link in sorted(links, key=lambda x: x.req_id):
            alm_req = fetched.get(link.req_id)
            if alm_req is None:
                skipped.append(link.req_id)
                continue
            updated.append(link.req_id)
            records.append(
                {
                    "req_id": link.req_id,
                    "alm_key": alm_req.alm_key,
                    "variants": sorted(link.variants),
                    "elements": sorted(link.elements),
                    "artifacts": sorted(link.artifacts),
                    "fmea_rows": sorted(link.fmea_rows),
                    "comment": format_trace_comment(baseline, link),
                }
            )

        self.push_out_dir.mkdir(parents=True, exist_ok=True)
        tag_slug = _TAG_SLUG_RE.sub("_", baseline.tag)
        out_file = self.push_out_dir / f"alm_push_{tag_slug}.json"
        payload = {
            "provider": self.provider_name,
            "baseline": baseline.model_dump(mode="json"),
            "links": records,
        }
        out_file.write_text(
            json.dumps(payload, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        return PushReport(
            provider=self.provider_name,
            tag=baseline.tag,
            commit_sha=baseline.commit_sha,
            updated_count=len(updated),
            skipped_count=len(skipped),
            updated_reqs=sorted(updated),
            skipped_reqs=sorted(skipped),
            output_path=str(out_file),
        )
