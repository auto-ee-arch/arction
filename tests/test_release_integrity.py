from pathlib import Path

from arction.editor.integrity import verify_variant
from arction.exporters.bundle import write_sha256_manifest


def test_release_integrity_round_trip_and_tampering(tmp_path: Path) -> None:
    bundle = tmp_path / "default"
    bundle.mkdir()
    (bundle / "ok").write_text("ok", encoding="utf-8")
    (bundle / "deleted").write_text("ok", encoding="utf-8")
    (bundle / "modified with space").write_text("ok", encoding="utf-8")
    write_sha256_manifest(bundle)
    assert verify_variant(tmp_path, "default")["status"] == "passed"
    (bundle / "deleted").unlink()
    (bundle / "modified with space").write_text("changed", encoding="utf-8")
    result = verify_variant(tmp_path, "default")
    assert result["status"] == "failed"
    assert {item["path"]: item["status"] for item in result["files"]} == {
        "ok": "passed",
        "deleted": "missing",
        "modified with space": "mismatched",
    }


def test_release_integrity_rejects_bad_manifests_and_path_aliases(tmp_path: Path) -> None:
    bundle = tmp_path / "default"
    bundle.mkdir()
    (bundle / "artifact").write_text("ok", encoding="utf-8")
    (tmp_path / "outside").write_text("outside", encoding="utf-8")
    (bundle / "symlink").symlink_to(tmp_path / "outside")
    manifest = write_sha256_manifest(bundle)
    digest = "f" * 64
    manifest.write_text(
        "\n".join(
            [f"{digest}  {value}" for value in [
                "../outside", "/outside", "C:/outside", "symlink", "manifest.sha256",
                "artifact", "artifact", "a//b"
            ]] + ["broken line"]
        ),
        encoding="utf-8",
    )
    result = verify_variant(tmp_path, "default")
    assert result["status"] == "failed"
    assert {item["status"] for item in result["files"]} == {"invalid", "mismatched"}
    assert verify_variant(tmp_path, "../default")["status"] == "failed"
    assert verify_variant(tmp_path, "missing")["status"] == "failed"
