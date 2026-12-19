"""Phase A tests for Arction v0.6 / Schema 1.3 (ADR 0034)."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.analysis.latency import compute_frame_tx_time_ms
from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import (
    DEFAULT_SCHEMA_VERSION,
    MAX_SUPPORTED_SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
    is_future_schema_version,
    is_native_architecture_schema,
    load_project,
)
from arction.editor import persistence
from arction.editor.documents import parse
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession
from arction.exporters.arxml import export_arxml
from arction.exporters.harness import export_harness
from arction.exporters.ldf import render_bus_ldf
from arction.initialize import initialize_project
from arction.schema.architecture_resources import (
    ChannelType,
    HardwareChannel,
    IOAllocation,
    PowerConsumption,
    PowerModeBreakdown,
)
from arction.schema.common import E2EProfile
from arction.schema.deployment import SignalRouting
from arction.schema.functional import FunctionalChainStep
from arction.schema.interfaces import E2EProtection, FrameSignalMapping
from arction.schema.topology import (
    ECU,
    BusInterface,
    LinScheduleSlot,
    LinScheduleTable,
    NetworkBus,
    PowerDomain,
    PowerInput,
)

runner = CliRunner()


def test_native_schema_predicate_and_version_bounds() -> None:
    assert SUPPORTED_SCHEMA_VERSIONS == ("1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6")
    assert MAX_SUPPORTED_SCHEMA_VERSION == "1.6"
    assert DEFAULT_SCHEMA_VERSION == "1.6"

    assert is_native_architecture_schema("1.0") is False
    assert is_native_architecture_schema("1.1") is False
    assert is_native_architecture_schema("1.2") is True
    assert is_native_architecture_schema("1.3") is True
    assert is_native_architecture_schema("1.4") is True
    assert is_native_architecture_schema("1.5") is True
    assert is_native_architecture_schema("1.6") is True
    assert is_native_architecture_schema("2.0") is True
    assert is_native_architecture_schema(None) is False
    assert is_native_architecture_schema("invalid") is False

    assert is_future_schema_version("1.2") is False
    assert is_future_schema_version("1.3") is False
    assert is_future_schema_version("1.4") is False
    assert is_future_schema_version("1.5") is False
    assert is_future_schema_version("1.6") is False
    assert is_future_schema_version("1.7") is True
    assert is_future_schema_version("2.0") is True


def test_schema_1_3_models_and_exact_bitrate_bps() -> None:
    bus = NetworkBus(
        id="bus:comfort_lin",
        name="ComfortLIN",
        bus_type="LIN",
        bitrate_bps=19200,
        lin_master_ref="ecu:bcm",
        lin_schedule_tables=[
            LinScheduleTable(
                id="normal_tbl",
                name="Normal Schedule",
                operating_mode="normal",
                slots=[
                    LinScheduleSlot(
                        frame_ref="frm:mirror",
                        slot_type="unconditional",
                        delay_ms=25.0,
                    ),
                    LinScheduleSlot(
                        frame_ref=None,
                        slot_type="diagnostic",
                        delay_ms=10.0,
                    ),
                ],
            )
        ],
    )
    assert bus.effective_bitrate_bps == 19200
    assert bus.effective_bitrate_kbps == pytest.approx(19.2)

    can_fd = NetworkBus(
        id="bus:motion_fd",
        name="MotionCANFD",
        bus_type="CAN_FD",
        bitrate_bps=500_000,
        data_bitrate_bps=2_000_000,
    )
    assert can_fd.effective_bitrate_bps == 500_000
    assert can_fd.effective_data_bitrate_bps == 2_000_000

    # Reject CAN_FD data_bitrate_bps < bitrate_bps
    with pytest.raises(ValueError, match="data bitrate"):
        NetworkBus(
            id="bus:bad_fd",
            name="BadFD",
            bus_type="CAN_FD",
            bitrate_bps=1_000_000,
            data_bitrate_bps=500_000,
        )

    # Reject bus missing both bitrate_bps and bitrate_kbps
    with pytest.raises(ValueError, match="bitrate_bps"):
        NetworkBus(id="bus:none", name="NoRate", bus_type="CAN")

    # ECU with architecture-level bus_interfaces & power/IO extensions
    ecu = ECU(
        id="ecu:adas",
        name="ADAS",
        ecu_type="DOMAIN",
        asil_capability="ASIL_D",
        os_platform="AUTOSAR_CP",
        bus_interfaces=[
            BusInterface(
                id="can_if_1",
                protocol="CAN_FD",
                controller="FlexCAN_0",
                transceiver="can_fd_2m",
                max_bitrate_bps=1_000_000,
                max_data_bitrate_bps=2_000_000,
                connector_label="J1",
                pin_label="A1/A2",
                shared_group="mux_a",
                assigned_bus_ref="bus:motion_fd",
            )
        ],
        power_in=PowerInput(
            source_ref="pwr:f1",
            max_current_a=8.0,
            return_path_ref="pwr:gnd_main",
            switchover_time_ms=2.5,
            backup_runtime_min=30.0,
        ),
        power_consumption=PowerConsumption(
            control_w=12.0,
            actuation_w=30.0,
            mode_breakdowns={
                "typical": PowerModeBreakdown(control_w=12.0, actuation_w=10.0),
                "peak": PowerModeBreakdown(control_w=20.0, actuation_w=60.0),
                "sleep": PowerModeBreakdown(control_w=0.05, actuation_w=0.0),
            },
        ),
        hardware_channels=[
            HardwareChannel(
                name="pwm_lamp",
                channel_type=ChannelType.PWM,
                voltage_min_v=9.0,
                voltage_max_v=16.0,
                pwm_freq_min_hz=100.0,
                pwm_freq_max_hz=1000.0,
                max_drive_current_ma=500.0,
                pin_label="P12",
                default_safe_state="LOW",
                harness_zone="front_left",
                multiplex_group="grp1",
            )
        ],
    )
    assert ecu.power_consumption is not None
    assert ecu.power_consumption.demand("typical") == 22.0
    assert ecu.power_consumption.demand("peak") == 80.0
    assert ecu.power_consumption.breakdown("peak") == (20.0, 60.0)

    pdom = PowerDomain(
        id="pwr:reserve",
        name="Reserve12V",
        supply_voltage_v=12.0,
        return_path_ref="pwr:gnd_main",
        switchover_time_ms=5.0,
        backup_runtime_min=15.0,
    )
    assert pdom.switchover_time_ms == 5.0
    assert pdom.backup_runtime_min == 15.0

    io_alloc = IOAllocation(
        id="alloc:lamp_pwm",
        port_ref="comp:lamp.out.pwm",
        ecu_ref="ecu:adas",
        channel="pwm_lamp",
        channel_type=ChannelType.PWM,
        expected_voltage_min_v=10.0,
        expected_voltage_max_v=14.0,
        expected_pwm_freq_hz=200.0,
        required_drive_current_ma=250.0,
        physical_endpoint="Headlamp Left LED Driver",
    )
    assert io_alloc.physical_endpoint == "Headlamp Left LED Driver"

    # FrameSignalMapping multiplexing, locking, PDU + E2EProtection extensions
    mapping = FrameSignalMapping(
        signal_ref="sig:mux_branch_0",
        start_bit=16,
        byte_order="intel",
        locked=True,
        pdu_id="pdu_brake",
        mux_switch_value=0,
    )
    assert mapping.locked is True
    assert mapping.pdu_id == "pdu_brake"
    with pytest.raises(ValueError, match="both a multiplexer"):
        FrameSignalMapping(
            signal_ref="sig:bad_mux",
            start_bit=0,
            is_multiplexer=True,
            mux_switch_value=1,
        )

    e2e = E2EProtection(
        profile=E2EProfile.PROFILE_01,
        data_id=273,
        crc_signal_ref="sig:crc",
        counter_signal_ref="sig:cnt",
        data_id_scope="global",
        receiver_policy="strict",
        forwarding_mode="terminate",
    )
    assert e2e.data_id_scope == "global"

    route = SignalRouting(
        id="route:speed",
        gateway_ecu_ref="ecu:gw",
        source_bus_ref="bus:chassis",
        target_bus_ref="bus:body",
        signal_ref="sig:speed",
        target_cycle_time_ms=20.0,
        conversion="scale:0.01,offset:0",
        timeout_ms=100.0,
        e2e_mode="terminate",
        gateway_delay_ms=1.5,
    )
    assert route.effective_gateway_delay_ms == 1.5

    step = FunctionalChainStep(
        **{
            "from": "comp:a.out.s",
            "to": "comp:b.in.s",
            "interface": "sig:speed",
            "budget_share_ms": 25.0,
            "wcet_source": "measured",
        }
    )
    assert step.budget_share_ms == 25.0
    assert step.wcet_source == "measured"


def test_exact_19200_bps_lin_timing_ldf_and_arxml(tmp_path: Path) -> None:
    """UX07-AC1: 19.2 kbps stores and round-trips as exact 19200 bit/s across engines."""
    root = initialize_project(tmp_path / "lin_192", name="Lin192", schema_version="1.3")
    (root / "interfaces" / "lin.yaml").write_text(
        """signals:
  - id: sig:mirror_cmd
    name: MirrorCmd
    datatype: uint8
    bit_length: 8
frames:
  - id: frm:mirror
    name: MirrorFrame
    bus_type: LIN
    can_id: 16
    dlc: 4
    cycle_time_ms: 50
    signals:
      - signal_ref: sig:mirror_cmd
        start_bit: 0
        byte_order: intel
""",
        encoding="utf-8",
    )
    (root / "topology" / "lin.yaml").write_text(
        """ecus:
  - id: ecu:bcm
    name: BCM
    ecu_type: ZONAL
    asil_capability: QM
    os_platform: AUTOSAR_CP
  - id: ecu:mirror
    name: Mirror
    ecu_type: ACTUATOR
    asil_capability: QM
    os_platform: BAREMETAL
networks:
  - id: bus:comfort_lin
    name: ComfortLIN
    bus_type: LIN
    bitrate_bps: 19200
    lin_master_ref: ecu:bcm
    nodes: [ecu:bcm, ecu:mirror]
""",
        encoding="utf-8",
    )
    (root / "deployment" / "lin.yaml").write_text(
        """communication_bindings:
  - id: bind:mirror
    frame_binding:
      frame_ref: frm:mirror
      bus_ref: bus:comfort_lin
      tx_ecu_ref: ecu:bcm
      rx_ecu_refs: [ecu:mirror]
""",
        encoding="utf-8",
    )

    loaded = load_project(root)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.3"
    bus = loaded.networks[0]
    assert bus.bitrate_bps == 19200
    assert bus.effective_bitrate_bps == 19200

    graph, diags = build_graph(loaded)
    assert diags == []
    # ADR 0013 holds for Schema 1.3 (never leaks legacy harness export)
    files, warns = export_harness(graph, tmp_path / "harness_out")
    assert files == []
    assert warns

    # Exact bit/s airtime math: (44 + 10*4) * 1.4 / 19.2 = 84 * 1.4 / 19.2 = 6.125 ms
    c_best, c_worst = compute_frame_tx_time_ms(graph.frames["frm:mirror"], bus)
    assert c_best == pytest.approx(84.0 / 19.2, rel=1e-6)
    assert c_worst == pytest.approx(84.0 * 1.4 / 19.2, rel=1e-6)

    # LDF renders exact 19.200 kbps
    ldf_text = render_bus_ldf(graph, bus)
    assert "LIN_speed = 19.200 kbps;" in ldf_text

    # ARXML renders exact 19200 BAUDRATE
    arxml_files = export_arxml(graph, tmp_path / "arxml")
    arxml_text = "\n".join(p.read_text(encoding="utf-8") for p in arxml_files)
    assert "<BAUDRATE>19200</BAUDRATE>" in arxml_text


def test_schema_1_2_to_1_3_migration_idempotent_and_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """COL06 & ADR 0034: 1.2 -> 1.3 lossless migration, bitrate preview, idempotency, rollback."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(
        tmp_path / "s12_upgrade",
        name="UpgradeMe",
        architecture="zonal",
        zones=2,
        network="CAN_FD",
        schema_version="1.2",
    )
    # Add release_policy and ffi_evidence to confirm lossless preservation
    manifest = root / "arction.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8")
        + "release_policy:\n  maturity_stage: architecture\n  policy_version: '2.0'\n",
        encoding="utf-8",
    )
    original = read_sources(root)
    loaded_before = load_project(root)
    assert loaded_before.config.schema_version == "1.2"
    assert loaded_before.networks[0].bitrate_kbps == 500
    assert loaded_before.networks[0].data_bitrate_kbps == 2000

    # Preview must be read-only and list explicit bitrate conversions
    # Arction 0.7: upgrading a native project is an explicit opt-in (ADR 0039).
    assert preview_migration(root).to_version == "1.2"
    plan = preview_migration(root, target_version="1.3")
    assert plan.from_version == "1.2"
    assert plan.to_version == "1.3"
    assert not plan.blockers
    assert "arction.yaml" in plan.changed_files
    assert "topology/controllers.yaml" in plan.changed_files
    kinds = {r["kind"] for r in plan.replacements}
    assert "bitrate_bps" in kinds
    assert "data_bitrate_bps" in kinds
    assert read_sources(root) == original

    # Inject write failure mid-migration -> full rollback to untouched original
    real_replace = persistence._replace
    failed_once = {"flag": False}

    def fail_on_topology(path: Path, text: str) -> None:
        if path.name == "controllers.yaml" and not failed_once["flag"]:
            failed_once["flag"] = True
            raise OSError("injected disk error")
        real_replace(path, text)

    monkeypatch.setattr(persistence, "_replace", fail_on_topology)
    with pytest.raises(OSError, match="injected disk error"):
        apply_migration(plan, confirmed=True)
    assert read_sources(root) == original
    assert not Store(root).journal.exists()
    monkeypatch.setattr(persistence, "_replace", real_replace)

    # Clean apply succeeds with verified SHA-256 backup
    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()
    assert read_sources(backup / "original-project") == original

    reloaded = load_project(root)
    assert reloaded.errors == []
    assert reloaded.config.schema_version == "1.3"
    assert reloaded.config.release_policy is not None
    assert reloaded.config.release_policy.policy_version == "2.0"
    assert reloaded.networks[0].bitrate_bps == 500_000
    assert reloaded.networks[0].data_bitrate_bps == 2_000_000
    assert reloaded.networks[0].bitrate_kbps is None

    # Idempotency: re-running migration produces zero file diffs
    second = preview_migration(root)
    assert second.changed_files == []
    cli_res = runner.invoke(app, ["migrate", str(root), "--apply", "--yes"])
    assert cli_res.exit_code == 0

    # Future schema (> 1.6) triggers LOAD-FUTURE-SCHEMA read-only mode
    future_dir = shutil.copytree(root, tmp_path / "future_1_7")
    f_cfg = future_dir / "arction.yaml"
    f_cfg.write_text(
        f_cfg.read_text(encoding="utf-8").replace("'1.3'", "'1.7'").replace('"1.3"', '"1.7"'),
        encoding="utf-8",
    )
    if parse(f_cfg.read_text(encoding="utf-8")).get("schema_version") != "1.7":
        f_cfg.write_text(
            f_cfg.read_text(encoding="utf-8").replace(
                "schema_version: 1.3", "schema_version: '1.7'"
            ),
            encoding="utf-8",
        )
    before_future = read_sources(future_dir)
    session = ProjectSession(future_dir)
    assert session.read_only is True
    assert session.state()["future_schema_version"] == "1.7"
    assert read_sources(future_dir) == before_future
