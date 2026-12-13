"""Creation, topology preview, and CLI coverage for ADR 0007."""

from pathlib import Path
from unittest.mock import patch

import pytest
from ruamel.yaml import YAML
from typer.testing import CliRunner

from arction.cli import app
from arction.core.loader import LAYER_SPECS, load_project
from arction.initialize import generate_topology, initialize_project

runner = CliRunner()


def test_blank_project(tmp_path: Path) -> None:
    root = initialize_project(tmp_path, name="Test: #1", description="Test with Unicode ⋆")
    project = load_project(root)
    assert not project.errors
    assert project.config.design_scope == "vehicle"
    assert project.config.project_name == "Test: #1"
    assert project.config.description == "Test with Unicode ⋆"
    assert project.config.default_variant == "default"
    assert [v.id for v in project.variants] == ["default"]
    assert not project.ecus and not project.requirements
    assert all((root / spec.directory).is_dir() for spec in LAYER_SPECS)


def test_cli_init(tmp_path: Path) -> None:
    root = tmp_path / "Demo"
    result = runner.invoke(
        app,
        [
            "init",
            str(root),
            "--scope",
            "system",
            "--architecture",
            "zonal",
            "--zones",
            "3",
            "--central",
            "2",
            "--network",
            "AUTOMOTIVE_ETHERNET",
            "--variant",
            "Base EV",
            "--variant",
            "Base-EV",
            "--variant",
            "2027",
            "--author",
            "R&D",
        ],
    )
    assert result.exit_code == 0, result.output
    project = load_project(root)
    assert not project.errors
    assert project.config.project_name == "Demo"
    assert project.config.author == "R&D"
    assert project.config.design_scope == "system"
    assert project.config.default_variant == "base_ev"
    assert [v.id for v in project.variants] == ["base_ev", "base_ev_2", "variant_2027"]
    assert len(project.ecus) == 5
    assert project.networks[0].nodes == [ecu.id for ecu in project.ecus]
    assert project.networks[0].bitrate_kbps == 100_000


def test_interactive_and_cancel(tmp_path: Path) -> None:
    root = tmp_path / "Wizard"
    answers = f"{root}\nMy design\nfeature\n\n\n"
    assert runner.invoke(app, ["init"], input=answers + "n\n").exit_code != 0
    assert not root.exists()
    result = runner.invoke(app, ["init"], input=answers + "y\n")
    assert result.exit_code == 0, result.output
    assert load_project(root).config.design_scope == "feature"


def test_invalid_options_and_existing_folder(tmp_path: Path) -> None:
    root = tmp_path / "New"
    for args in [
        ["--architecture", "invalid"],
        ["--architecture", "zonal", "--zones", "0"],
        ["--variant", "Base", "--variant", "base"],
    ]:
        assert runner.invoke(app, ["init", str(root), *args]).exit_code != 0
        assert not root.exists()
    root.mkdir()
    (root / "arction.yaml").write_text("existing", encoding="utf-8")
    assert runner.invoke(app, ["init", str(root)]).exit_code != 0
    assert (root / "arction.yaml").read_text(encoding="utf-8") == "existing"
    assert len(list(root.iterdir())) == 1


def test_partial_creation_is_rolled_back(tmp_path: Path) -> None:
    with patch.object(YAML, "dump", side_effect=OSError("test failure")), pytest.raises(OSError):
        initialize_project(tmp_path / "Broken")
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("layout", ["centralized", "domain", "distributed", "zonal"])
def test_preview_preserves_existing_ids(layout: str) -> None:
    first = generate_topology(layout, 3)
    used = [obj["id"] for values in first.values() for obj in values]
    second = generate_topology(layout, 3, existing=used, req_refs=["req:demo"])
    for entries in second.values():
        for item in entries:
            assert item["id"] not in used
            assert item["req_refs"] == ["req:demo"]
    assert second["networks"][0]["nodes"] == [x["id"] for x in second["ecus"]]
