"""Core Arction compiler stages: loader, variant expressions, graph, slicer, diff."""

from arction.core.diff import (
    BreakingChange,
    BusLoadDelta,
    DiffReport,
    diff_architectures,
    diff_projects,
    render_diff_markdown,
)
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, LoadedProject, export_json_schemas, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.core.variant_expr import (
    VariantExprError,
    evaluate_variant_spec,
    parse_variant_expr,
    validate_variant_spec,
)

__all__ = [
    "ArchitectureGraph",
    "BreakingChange",
    "BusLoadDelta",
    "Diagnostic",
    "DiffReport",
    "LoadedProject",
    "VariantExprError",
    "build_graph",
    "diff_architectures",
    "diff_projects",
    "evaluate_variant_spec",
    "export_json_schemas",
    "load_project",
    "parse_variant_expr",
    "render_diff_markdown",
    "slice_ecu_graph",
    "slice_project_variant",
    "validate_variant_spec",
]
