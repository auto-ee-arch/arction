"""CLI commands for architecture alternatives and trade-off comparison (ALT01/ALT02)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any

import typer

from arction.analysis.tradeoff import compare_alternatives, render_tradeoff_markdown
from arction.editor.alternatives import (
    create_alternative,
    delete_alternative,
    export_alternative,
    list_alternatives,
    preview_adopt_alternative,
)
from arction.editor.session import ProjectSession

alternative_app = typer.Typer(
    name="alternative",
    help="Manage isolated local architecture alternatives under .arction/alternatives/ (ALT01).",
    no_args_is_help=True,
)


@alternative_app.command("create")
def alt_create(
    name: Annotated[str, typer.Argument(help="Human-readable name for the candidate alternative.")],
    path: Annotated[Path, typer.Option("--path", "-p", help="Project root directory.")] = Path("."),
    alt_id: Annotated[str | None, typer.Option("--id", help="Explicit alternative ID.")] = None,
    description: Annotated[str, typer.Option("--description", "-d")] = "",
    from_alt: Annotated[
        str | None, typer.Option("--from", help="Clone from an existing alternative ID.")
    ] = None,
) -> None:
    """Create a new isolated architecture alternative from the current baseline."""
    try:
        meta = create_alternative(
            path, name=name, alt_id=alt_id, description=description, from_alt_id=from_alt
        )
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(json.dumps(meta, indent=2))


@alternative_app.command("list")
def alt_list(
    path: Annotated[Path, typer.Argument(help="Project root directory.")] = Path("."),
) -> None:
    """List local candidate alternatives and baseline drift status."""
    try:
        rows = list_alternatives(path)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(json.dumps(rows, indent=2))


@alternative_app.command("delete")
def alt_delete(
    alt_id: Annotated[str, typer.Argument(help="Alternative ID to delete.")],
    path: Annotated[Path, typer.Option("--path", "-p")] = Path("."),
) -> None:
    """Delete an isolated candidate alternative."""
    try:
        res = delete_alternative(path, alt_id)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(json.dumps(res, indent=2))


@alternative_app.command("export")
def alt_export(
    alt_id: Annotated[str, typer.Argument(help="Alternative ID to export.")],
    out_dir: Annotated[Path, typer.Argument(help="Destination folder for exported YAML copy.")],
    path: Annotated[Path, typer.Option("--path", "-p")] = Path("."),
) -> None:
    """Export an isolated candidate alternative to a standalone directory."""
    try:
        res = export_alternative(path, alt_id, out_dir)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(json.dumps(res, indent=2))


@alternative_app.command("preview-adopt")
def alt_preview_adopt(
    alt_id: Annotated[str, typer.Argument(help="Alternative ID to preview adoption for.")],
    path: Annotated[Path, typer.Option("--path", "-p")] = Path("."),
) -> None:
    """Show three-way object-level diff and conflicts before adopting an alternative."""
    try:
        report = preview_adopt_alternative(path, alt_id)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(json.dumps(report, indent=2))


@alternative_app.command("adopt")
def alt_adopt(
    alt_id: Annotated[str, typer.Argument(help="Alternative ID to adopt into main model.")],
    path: Annotated[Path, typer.Option("--path", "-p")] = Path("."),
    select_id: Annotated[
        list[str] | None, typer.Option("--id", help="Adopt only specific entity IDs.")
    ] = None,
    yes: Annotated[bool, typer.Option("--yes", help="Confirm adoption without prompting.")] = False,
) -> None:
    """Selectively adopt changes from an alternative into the main project."""
    try:
        session = ProjectSession(path)
        try:
            if not yes and not typer.confirm(f"Adopt changes from alternative '{alt_id}'?"):
                res = session.call(
                    "alternative.adopt",
                    {"version": session.version, "alt_id": alt_id, "confirmed": False},
                )
                typer.echo(json.dumps({"adopted": res["adopted"], "cancelled": True}, indent=2))
                return
            res = session.call(
                "alternative.adopt",
                {
                    "version": session.version,
                    "alt_id": alt_id,
                    "confirmed": True,
                    **({"selected_ids": select_id} if select_id else {}),
                },
            )
            if res.get("adopted"):
                session.call("project.save", {"version": session.version})
            typer.echo(
                json.dumps(
                    {
                        "alt_id": res["alt_id"],
                        "adopted": res["adopted"],
                        "adopted_ids": res["adopted_ids"],
                        "provenance": res.get("provenance"),
                    },
                    indent=2,
                )
            )
        finally:
            session.close()
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc


def compare_alternatives_cmd(
    candidates: Annotated[
        list[str],
        typer.Argument(
            help="Two or more candidate IDs ('main', local alt IDs) or project/bundle paths."
        ),
    ],
    path: Annotated[
        Path, typer.Option("--path", "-p", help="Project root for local alternatives.")
    ] = Path("."),
    variant: Annotated[
        str | None, typer.Option("--variant", help="Locked vehicle variant.")
    ] = None,
    operating_mode: Annotated[
        str, typer.Option("--mode", help="Locked power operating mode.")
    ] = "typical",
    policy_stage: Annotated[
        str | None, typer.Option("--policy-stage", help="Locked maturity policy stage.")
    ] = None,
    fmt: Annotated[
        str, typer.Option("--format", "-f", help="Output format: 'json' or 'markdown'.")
    ] = "markdown",
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Optional output file.")] = None,
) -> None:
    """Compare 2..N architecture alternatives or release bundles across 8 dimensions (ALT02)."""
    try:
        specs: list[dict[str, Any]] = []
        for raw in candidates:
            cand_path = Path(raw)
            if cand_path.exists():
                specs.append(
                    {"id": cand_path.name, "label": cand_path.name, "path": str(cand_path)}
                )
            else:
                specs.append({"id": raw, "label": raw})
        report = compare_alternatives(
            specs,
            root=path if path.is_dir() else None,
            variant=variant,
            operating_mode=operating_mode,
            policy_stage=policy_stage,
        )
        text = (
            json.dumps(report, indent=2, ensure_ascii=False) + "\n"
            if fmt.lower() == "json"
            else render_tradeoff_markdown(report)
        )
        if out is not None:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(text, encoding="utf-8")
        else:
            typer.echo(text, nl=False)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
