"""Stage 4 tests: ALM providers (Jira Cloud/DC, Codebeamer, Polarion, file), escaping & sync."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import httpx
import pytest
import respx

from arction.connectors.alm import (
    BaselineInfo,
    CodebeamerProvider,
    FileAlmProvider,
    JiraProvider,
    PolarionProvider,
    TraceLink,
    escape_cbql,
    escape_jql,
    escape_lucene,
    pull_alm_requirements,
    push_alm_baseline,
    resolve_commit_sha,
    verify_alm_requirements,
)
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant


def test_query_escaping_helpers() -> None:
    assert escape_jql('REQ-"1"\\A') == 'REQ-\\"1\\"\\\\A'
    assert escape_cbql("REQ-'1'\\A") == "REQ-\\'1\\'\\\\A"
    esc_luc = escape_lucene('REQ-1 && (a:b) || "x"*')
    assert r"\-" in esc_luc
    assert r"\&&" in esc_luc
    assert r"\||" in esc_luc
    assert r"\(" in esc_luc and r"\)" in esc_luc
    assert r"\:" in esc_luc and r"\*" in esc_luc


def test_resolve_commit_sha_falls_back_to_github_sha(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("GITHUB_SHA", "deadbeef1234567890abcdef")
    # Simulate missing `git` binary inside runtime Docker container
    monkeypatch.setattr(
        "arction.connectors.alm.base.subprocess.run",
        lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("git not found")),
    )
    assert resolve_commit_sha(tmp_path) == "deadbeef1234567890abcdef"


@respx.mock
def test_jira_cloud_v3_jql_endpoint_pagination_retry_and_idempotent_push(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TEST_JIRA_TOKEN", "tok-secret")
    monkeypatch.setenv("TEST_JIRA_USER", "bot@example.test")
    base = "https://jira.example.test"

    # Page 1 returns 429 once -> retry succeeds with nextPageToken; Page 2 returns isLast=True
    search_route = respx.post(f"{base}/rest/api/3/search/jql").mock(
        side_effect=[
            httpx.Response(429, headers={"Retry-After": "0"}),
            httpx.Response(
                200,
                json={
                    "issues": [
                        {
                            "key": "LIGHT-12",
                            "fields": {
                                "summary": "Auto Beam",
                                "status": {"name": "Approved"},
                                "customfield_10010": "REQ-EXT-LIGHT-012",
                                "customfield_10011": {"value": "ASIL_B"},
                            },
                        }
                    ],
                    "isLast": False,
                    "nextPageToken": "tok-page-2",
                },
            ),
            httpx.Response(
                200,
                json={
                    "issues": [
                        {
                            "key": "SAF-1",
                            "fields": {
                                "summary": "Headlight Safety",
                                "status": {"name": "Approved"},
                                "customfield_10010": "REQ-SAF-LIGHT-001",
                                "customfield_10011": {"value": "ASIL_B"},
                            },
                        }
                    ],
                    "isLast": True,
                },
            ),
        ]
    )

    provider = JiraProvider(
        base_url=base,
        project="VEH",
        api_version="cloud_v3",
        token_env="TEST_JIRA_TOKEN",
        user_env="TEST_JIRA_USER",
        req_id_field="customfield_10010",
        asil_field="customfield_10011",
    )
    fetched = provider.fetch(["REQ-EXT-LIGHT-012", "REQ-SAF-LIGHT-001"])
    assert set(fetched) == {"REQ-EXT-LIGHT-012", "REQ-SAF-LIGHT-001"}
    assert search_route.call_count == 3
    assert fetched["REQ-EXT-LIGHT-012"].alm_key == "LIGHT-12"
    assert fetched["REQ-EXT-LIGHT-012"].asil is not None
    assert fetched["REQ-EXT-LIGHT-012"].asil.value == "ASIL_B"

    # Push trace: remote link + comment (idempotent on existing marker)
    respx.post(f"{base}/rest/api/3/search/jql").mock(
        return_value=httpx.Response(
            200,
            json={
                "issues": [
                    {
                        "key": "LIGHT-12",
                        "fields": {
                            "summary": "Auto Beam",
                            "status": {"name": "Approved"},
                            "customfield_10010": "REQ-EXT-LIGHT-012",
                        },
                    }
                ],
                "isLast": True,
            },
        )
    )
    rl_route = respx.post(f"{base}/rest/api/3/issue/LIGHT-12/remotelink").mock(
        return_value=httpx.Response(201, json={"id": 1})
    )
    respx.get(f"{base}/rest/api/3/issue/LIGHT-12/comment").mock(
        side_effect=[
            httpx.Response(200, json={"comments": []}),
            httpx.Response(
                200,
                json={"comments": [{"body": "Arction Baseline v0.3.0 (arction-baseline:v0.3.0)"}]},
            ),
        ]
    )
    cmt_route = respx.post(f"{base}/rest/api/3/issue/LIGHT-12/comment").mock(
        return_value=httpx.Response(201, json={"id": "c1"})
    )

    baseline = BaselineInfo(project_name="poc", tag="v0.3.0", commit_sha="abc123456789")
    links = [TraceLink(req_id="REQ-EXT-LIGHT-012", elements=["fc:lighting.auto_headlight"])]
    rep1 = provider.push_trace(baseline, links)
    rep2 = provider.push_trace(baseline, links)
    assert rep1.updated_count == 1
    assert rep2.updated_count == 1
    assert rl_route.call_count == 2
    assert cmt_route.call_count == 1  # second push skipped duplicate comment!


@respx.mock
def test_jira_dc_v2_codebeamer_and_polarion_providers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TEST_ALM_TOKEN", "secret-tok")

    # 1. Jira DC v2 (/rest/api/2/search)
    respx.post("https://jira-dc.test/rest/api/2/search").mock(
        return_value=httpx.Response(
            200,
            json={
                "total": 1,
                "issues": [
                    {
                        "key": "REQ-1",
                        "fields": {"summary": "DC Req", "status": {"name": "Approved"}},
                    }
                ],
            },
        )
    )
    dc = JiraProvider(
        base_url="https://jira-dc.test",
        api_version="dc_v2",
        token_env="TEST_ALM_TOKEN",
        user_env=None,
    )
    assert "REQ-1" in dc.fetch(["REQ-1"])

    # 2. Codebeamer REST v3
    respx.post("https://cb.test/api/v3/items/query").mock(
        return_value=httpx.Response(
            200,
            json={
                "total": 1,
                "items": [
                    {
                        "id": 4201,
                        "name": "REQ-EXT-LIGHT-012",
                        "summary": "Auto Beam CB",
                        "status": {"name": "Approved"},
                        "customFields": [{"name": "asil", "value": [{"name": "ASIL_B"}]}],
                    }
                ],
            },
        )
    )
    respx.get("https://cb.test/api/v3/items/4201/comments").mock(
        return_value=httpx.Response(200, json=[])
    )
    cb_post = respx.post("https://cb.test/api/v3/items/4201/comments").mock(
        return_value=httpx.Response(201, json={"id": 9})
    )
    cb = CodebeamerProvider(base_url="https://cb.test", project="EV", token_env="TEST_ALM_TOKEN")
    cb_reqs = cb.fetch(["REQ-EXT-LIGHT-012"])
    assert cb_reqs["REQ-EXT-LIGHT-012"].alm_key == "4201"
    cb_rep = cb.push_trace(
        BaselineInfo(project_name="poc", tag="v0.3.0", commit_sha="1234567890ab"),
        [TraceLink(req_id="REQ-EXT-LIGHT-012", elements=["fc:lighting.auto_headlight"])],
    )
    assert cb_rep.updated_count == 1 and cb_post.called

    # 3. Polarion REST v1
    respx.get("https://pol.test/polarion/rest/v1/projects/EV/workitems").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "EV/REQ-EXT-LIGHT-012",
                        "attributes": {
                            "id": "REQ-EXT-LIGHT-012",
                            "title": "Auto Beam Polarion",
                            "status": "approved",
                            "asil": "ASIL_B",
                        },
                    }
                ],
                "links": {},
            },
        )
    )
    respx.get(
        "https://pol.test/polarion/rest/v1/projects/EV/workitems/REQ-EXT-LIGHT-012/comments"
    ).mock(return_value=httpx.Response(200, json={"data": []}))
    pol_post = respx.post(
        "https://pol.test/polarion/rest/v1/projects/EV/workitems/REQ-EXT-LIGHT-012/comments"
    ).mock(return_value=httpx.Response(201, json={"data": []}))
    pol = PolarionProvider(base_url="https://pol.test", project="EV", token_env="TEST_ALM_TOKEN")
    pol_reqs = pol.fetch(["REQ-EXT-LIGHT-012"])
    assert pol_reqs["REQ-EXT-LIGHT-012"].status == "approved"
    pol_rep = pol.push_trace(
        BaselineInfo(project_name="poc", tag="v0.3.0", commit_sha="1234567890ab"),
        [TraceLink(req_id="REQ-EXT-LIGHT-012", elements=["fc:lighting.auto_headlight"])],
    )
    assert pol_rep.updated_count == 1 and pol_post.called


def test_file_provider_verify_alm_001_003_pull_and_push(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = tmp_path / "poc"
    shutil.copytree(example_poc_dir, repo)

    # 1. Clean verify against bundled alm_export.json
    loaded = load_project(repo)
    graph, diags = build_graph(loaded)
    assert diags == []
    provider = FileAlmProvider(repo / "alm" / "alm_export.json", push_out_dir=tmp_path / "push")
    assert verify_alm_requirements(graph, provider) == []

    # 2. Introduce ALM-001 (missing), ALM-002 (draft), ALM-003 (ASIL mismatch)
    bad_alm = tmp_path / "bad_alm.json"
    bad_alm.write_text(
        json.dumps(
            {
                "requirements": [
                    {
                        "req_id": "REQ-EXT-LIGHT-012",
                        "title": "Auto Beam",
                        "asil": "ASIL_D",
                        "status": "Approved",
                    },
                    {
                        "req_id": "REQ-SAF-LIGHT-001",
                        "title": "Safety",
                        "asil": "ASIL_B",
                        "status": "Draft",
                    },
                    {
                        "req_id": "REQ-EXT-LIGHT-025",
                        "title": "Rear",
                        "asil": "ASIL_B",
                        "status": "Approved",
                    },
                ]
            }
        ),
        encoding="utf-8",
    )
    bad_provider = FileAlmProvider(bad_alm)
    findings = verify_alm_requirements(graph, bad_provider)
    codes = {f.code for f in findings}
    assert codes == {"ALM-001", "ALM-002", "ALM-003"}

    # 3. Pull dry-run vs --write
    _, diffs, written_none = pull_alm_requirements(
        graph, bad_provider, project_root=repo, write=False
    )
    assert written_none is None
    assert len(diffs) >= 2
    out_yaml = tmp_path / "synced_reqs.yaml"
    _, _, written_path = pull_alm_requirements(
        graph, provider, project_root=repo, write=True, out_file=out_yaml
    )
    assert written_path == out_yaml
    assert "REQ-EXT-LIGHT-012" in out_yaml.read_text(encoding="utf-8")

    # 4. Push baseline offline
    sliced_g, s_diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert s_diags == []
    push_rep = push_alm_baseline(
        sliced_g,
        provider,
        tag="v0.3.0-test",
        commit_sha="0123456789abcdef",
    )
    assert push_rep.updated_count == 4
    assert push_rep.output_path is not None
    pushed_data = json.loads(Path(push_rep.output_path).read_text(encoding="utf-8"))
    assert pushed_data["baseline"]["tag"] == "v0.3.0-test"
    assert len(pushed_data["links"]) == 4
