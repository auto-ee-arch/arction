"""Tests for variant expression AST engine, 150%->100% variant slicing, and Tier-1 ECU slicing."""

from __future__ import annotations

from pathlib import Path

import pytest

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.core.variant_expr import (
    VariantExprError,
    evaluate_variant_spec,
    parse_variant_expr,
    validate_variant_spec,
)
from arction.schema.variants import FeatureFlag, VehicleVariant


def _sample_features() -> dict[str, FeatureFlag]:
    return {
        "has_matrix_led": FeatureFlag(id="has_matrix_led", type="bool", default=False),
        "region_na": FeatureFlag(id="region_na", type="bool", default=False),
        "headlight_type": FeatureFlag(
            id="headlight_type",
            type="enum",
            values=["HALOGEN", "LED", "MATRIX_LED"],
            default="LED",
        ),
    }


def _sample_variants() -> dict[str, VehicleVariant]:
    return {
        "base_ev": VehicleVariant(
            id="base_ev",
            name="Base EV",
            features={"has_matrix_led": False, "headlight_type": "LED", "region_na": True},
        ),
        "flagship_ev": VehicleVariant(
            id="flagship_ev",
            name="Flagship EV",
            features={"has_matrix_led": True, "headlight_type": "MATRIX_LED", "region_na": False},
        ),
    }


def test_variant_expression_evaluation_boolean_and_enum() -> None:
    feats = _sample_features()
    vars_map = _sample_variants()

    expr = "headlight_type == 'MATRIX_LED' && !region_na"
    assert validate_variant_spec(expr, feats, vars_map) == []
    assert evaluate_variant_spec(expr, vars_map["flagship_ev"], feats) is True
    assert evaluate_variant_spec(expr, vars_map["base_ev"], feats) is False

    in_expr = "headlight_type in ['LED', 'MATRIX_LED'] || has_matrix_led"
    assert validate_variant_spec(in_expr, feats, vars_map) == []
    assert evaluate_variant_spec(in_expr, vars_map["base_ev"], feats) is True
    assert evaluate_variant_spec(in_expr, vars_map["flagship_ev"], feats) is True

    neq_expr = "headlight_type != 'HALOGEN' && (has_matrix_led || region_na)"
    assert validate_variant_spec(neq_expr, feats, vars_map) == []
    assert evaluate_variant_spec(neq_expr, vars_map["base_ev"], feats) is True


def test_variant_expression_static_validation_catches_errors() -> None:
    feats = _sample_features()
    vars_map = _sample_variants()

    assert validate_variant_spec("unknown_flag && !region_na", feats, vars_map)
    assert validate_variant_spec("headlight_type == 'LASER'", feats, vars_map)
    assert validate_variant_spec("headlight_type", feats, vars_map)  # bare enum
    assert validate_variant_spec("has_matrix_led == 'LED'", feats, vars_map)  # type mismatch
    assert validate_variant_spec(["flaghsip_ev"], feats, vars_map)  # typo in shorthand list

    with pytest.raises(VariantExprError):
        parse_variant_expr("has_matrix_led && (")


def test_150_to_100_variant_slicing_prunes_child_signals_cleanly(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)

    base_sliced = slice_project_variant(loaded, "base_ev")
    base_graph, base_diags = build_graph(base_sliced)
    assert base_diags == []
    assert "sig:body.matrix_zone_mask" not in base_graph.signals
    base_cmd_frame = base_graph.frames["frm:front_can.lighting_cmd_01"]
    assert all(m.signal_ref != "sig:body.matrix_zone_mask" for m in base_cmd_frame.signals)
    assert len(base_graph.chains["fc:lighting.auto_headlight"].steps) == 3

    flag_sliced = slice_project_variant(loaded, "flagship_ev")
    flag_graph, flag_diags = build_graph(flag_sliced)
    assert flag_diags == []
    assert "sig:body.matrix_zone_mask" in flag_graph.signals
    flag_cmd_frame = flag_graph.frames["frm:front_can.lighting_cmd_01"]
    assert any(m.signal_ref == "sig:body.matrix_zone_mask" for m in flag_cmd_frame.signals)
    assert len(flag_graph.chains["fc:lighting.auto_headlight"].steps) == 4


def test_tier1_ecu_slicing_isolates_supplier_ip(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    flag_graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    zf_slice = slice_ecu_graph(flag_graph, "ecu:zonal_front")
    # Front zonal buses, frames, signals, services, and pinouts are preserved
    assert "bus:front_can" in zf_slice.buses
    assert "bus:eth_backbone" in zf_slice.buses
    assert "frm:front_can.sensor_cluster_01" in zf_slice.frames
    assert "frm:front_can.lighting_cmd_01" in zf_slice.frames
    assert "svc:lighting.set_beam_state" in zf_slice.services
    assert "pinout:zf.front_can_h" in zf_slice.pinouts
    assert "pwr:pdc_main.efuse_04" in zf_slice.fuse_channels

    # Unrelated rear zonal IP is completely stripped
    assert "bus:rear_can" not in zf_slice.buses
    assert "ecu:zonal_rear" not in zf_slice.ecus
    assert "ecu:actuator_tail_light" not in zf_slice.ecus
    assert "frm:rear_can.tail_cmd_01" not in zf_slice.frames
    assert "sig:body.rear_tail_cmd" not in zf_slice.signals
    assert "svc:lighting.set_rear_tail_state" not in zf_slice.services
    assert "pwr:pdc_main.efuse_07" not in zf_slice.fuse_channels
    assert "pwr:pdc_main.efuse_08" not in zf_slice.fuse_channels
    # Peer ECU stubs strip internal connectors and power_in
    assert zf_slice.ecus["ecu:central_compute"].connectors == []
    assert zf_slice.ecus["ecu:central_compute"].power_in is None
