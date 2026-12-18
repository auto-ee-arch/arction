"""Verify the immutable B1 and B2 safety baselines on disposable copies."""

import json
import shutil
from pathlib import Path

import pytest

from arction.core.baseline_diff import compare_baselines
from arction.editor.integrity import verify_variant


def test_release_safety_precedes_compact_graph(tmp_path: Path) -> None:
    for name in ("base", "head"):
        bundle = tmp_path / name
        (bundle / "safety").mkdir(parents=True)
        (bundle / "graph.json").write_text(json.dumps({
            "viewpoints": {"safety": {"fault_trees": [], "fmea": [{"element_id": "ecu:x"}]}}
        }))
        (bundle / "safety" / "fmea.json").write_text(json.dumps({
            "project_name": "Safety", "fault_trees": [],
        }))
    comparison = compare_baselines(tmp_path / "base", tmp_path / "head")
    assert comparison["metrics"]["safety"]["same_scope_chains"] == []


def test_b1_b2_safety_scope_and_integrity(tmp_path: Path) -> None:
    history = Path("/historical")
    if not history.is_dir():
        pytest.skip("Mount the archived releases at /historical")
    for label, digest, count in (("B1", "0660cd352329", 117), ("B2", "8e2e8e4a4858", 127)):
        root = tmp_path / label
        shutil.copytree(history / f"release-{digest}", root)
        result = verify_variant(root, "default")
        assert result["status"] == "passed"
        assert result["managed_file_count"] == count

    diff = compare_baselines(tmp_path / "B1", tmp_path / "B2", variant="default")
    safety = diff["metrics"]["safety"]
    assert len(safety["same_scope_chains"]) == 16
    assert len(safety["added_scope_chains"]) == 4
    assert not safety["removed_scope_chains"]
    band = safety["asil_b_to_d"]
    assert (band["base_total"], band["same_scope_head"], band["added_scope_count"],
            band["head_total"]) == (138, 90, 24, 114)
    assert band["same_scope_reduction_pct"] == 34.8
    assert (safety["all_asil"]["base_total"], safety["all_asil"]["head_total"]) == (146, 120)
    assert (safety["unique_failure_modes_base"], safety["unique_failure_modes_head"]) == (71, 68)
    changes = {row["chain_id"]: row for row in safety["chain_deltas"]}
    for chain in ("fc:brakeintervention", "fc:steeringinhibit"):
        assert changes[chain]["base_spf_count"] == 9
        assert changes[chain]["head_spf_count"] == 2

    # A changed managed artifact is identified in the copy, leaving both inputs intact.
    (tmp_path / "B2/default/safety/fmea.json").write_text("{}")
    tampered = verify_variant(tmp_path / "B2", "default")
    assert tampered["status"] == "failed"
    assert any(row["path"] == "safety/fmea.json" and row["status"] != "passed"
               for row in tampered["files"])
