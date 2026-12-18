"""ECAD Harness wire-list exporter: derived + explicit overrides, CSV and VDA KBL 2.4 XML subset."""

from __future__ import annotations

import csv
import io
import math
import re
from pathlib import Path
from typing import Literal

import networkx as nx
from lxml import etree
from pydantic import BaseModel, Field

from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.schema.harness import (
    ISO_6722_AMPACITY,
    EcuPinEndpoint,
    Endpoint,
    FuseEndpoint,
    SpliceEndpoint,
    max_ampacity_a,
)

_ID_RE = re.compile(r"[^A-Za-z0-9_]")

__all__ = [
    "ISO_6722_AMPACITY",
    "HarnessExportResult",
    "ResolvedWire",
    "derive_wires",
    "export_harness",
    "max_ampacity_a",
    "render_harness_kbl",
    "render_wire_list_csv",
]


class ResolvedWire(BaseModel):
    """Normalized physical wire ready for CSV and KBL 2.4 export."""

    wire_id: str
    harness: str
    from_device: str
    from_connector: str
    from_pin: str
    to_device: str
    to_connector: str
    to_pin: str
    signal: str
    net_key: str
    cross_section_mm2: float
    color: str = ""
    twisted_with: str = ""
    length_mm: float | None = None
    source: Literal["derived", "explicit"]


class HarnessExportResult(BaseModel):
    """Result of deriving & merging harness wires along with diagnostic warnings."""

    wires: list[ResolvedWire] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


def _ep_key(ep: Endpoint) -> str:
    if isinstance(ep, EcuPinEndpoint):
        return f"ecu:{ep.ecu_ref}:{ep.connector_id}:{ep.pin}"
    if isinstance(ep, FuseEndpoint):
        return f"fuse:{ep.fuse_ref}"
    if isinstance(ep, SpliceEndpoint):
        return f"splice:{ep.splice_ref}"
    return f"inline:{ep.inline_ref}:{ep.cavity}"


def _ep_tuple(graph: ArchitectureGraph, ep: Endpoint) -> tuple[str, str, str]:
    if isinstance(ep, EcuPinEndpoint):
        return (ep.ecu_ref, ep.connector_id, ep.pin)
    if isinstance(ep, FuseEndpoint):
        pdom = graph.power_domain_of_fuse(ep.fuse_ref)
        ch = graph.fuse_channels.get(ep.fuse_ref)
        term = ch.output_terminal if (ch is not None and ch.output_terminal) else ep.fuse_ref
        return (pdom.id if pdom else "pwr:unknown", ep.fuse_ref, term)
    if isinstance(ep, SpliceEndpoint):
        return (ep.splice_ref, "SPLICE", "1")
    return (ep.inline_ref, ep.inline_ref, ep.cavity)


def derive_wires(graph: ArchitectureGraph) -> HarnessExportResult:
    """Derive harness wires from pinouts & power feeds, applying narrowed explicit overrides.

    Explicit wire override precedence is narrowed per `(net_key, endpoint_pair)` or routed
    same-net path (through splices/inlines) so unrelated derived wires on the same pin are kept.
    """
    warnings: list[str] = []
    explicit_wires: list[ResolvedWire] = []
    direct_overrides: set[tuple[frozenset[str], str | None]] = set()
    routed_net_graphs: dict[str, nx.Graph] = {}
    explicit_fuse_ecu_pairs: set[tuple[str, str]] = set()

    # 1. Collect explicit wires and build narrow override indexes
    for hrn in graph.sorted_values(graph.harnesses):
        for w in sorted(hrn.wires, key=lambda x: x.id):
            k_from = _ep_key(w.from_end)
            k_to = _ep_key(w.to_end)
            net_key = w.bus_ref or w.fuse_ref or (w.signal_name or None)
            direct_overrides.add((frozenset({k_from, k_to}), net_key))
            if net_key is not None:
                g_net = routed_net_graphs.setdefault(net_key, nx.Graph())
                g_net.add_edge(k_from, k_to)
            if isinstance(w.from_end, FuseEndpoint) and isinstance(w.to_end, EcuPinEndpoint):
                explicit_fuse_ecu_pairs.add((w.from_end.fuse_ref, w.to_end.ecu_ref))
            elif isinstance(w.to_end, FuseEndpoint) and isinstance(w.from_end, EcuPinEndpoint):
                explicit_fuse_ecu_pairs.add((w.to_end.fuse_ref, w.from_end.ecu_ref))

            f_dev, f_conn, f_pin = _ep_tuple(graph, w.from_end)
            t_dev, t_conn, t_pin = _ep_tuple(graph, w.to_end)
            explicit_wires.append(
                ResolvedWire(
                    wire_id=w.id,
                    harness=hrn.id,
                    from_device=f_dev,
                    from_connector=f_conn,
                    from_pin=f_pin,
                    to_device=t_dev,
                    to_connector=t_conn,
                    to_pin=t_pin,
                    signal=w.signal_name or w.bus_ref or w.fuse_ref or w.id,
                    net_key=net_key or "",
                    cross_section_mm2=w.cross_section_mm2,
                    color=w.color or "",
                    twisted_with=w.twisted_with or "",
                    length_mm=w.length_mm,
                    source="explicit",
                )
            )

    def _is_overridden(ep_a: str, ep_b: str, net_key: str) -> bool:
        pair = frozenset({ep_a, ep_b})
        if (pair, net_key) in direct_overrides or (pair, None) in direct_overrides:
            return True
        g_net = routed_net_graphs.get(net_key)
        return (
            g_net is not None
            and ep_a in g_net
            and ep_b in g_net
            and bool(nx.has_path(g_net, ep_a, ep_b))
        )

    def _is_power_overridden(
        fuse_id: str,
        ecu_id: str,
        k_from: str,
        k_to: str,
        *,
        has_explicit_pin: bool,
    ) -> bool:
        if _is_overridden(k_from, k_to, fuse_id):
            return True
        if has_explicit_pin:
            return False
        if (fuse_id, ecu_id) in explicit_fuse_ecu_pairs:
            return True
        g_net = routed_net_graphs.get(fuse_id)
        if g_net is not None and k_from in g_net:
            ecu_prefix = f"ecu:{ecu_id}:"
            for node in nx.node_connected_component(g_net, k_from):
                if isinstance(node, str) and node.startswith(ecu_prefix):
                    return True
        return False

    derived_wires: list[ResolvedWire] = []

    # 2. Derive bus wires from PinoutMappings
    for bus in graph.sorted_values(graph.buses):
        bus_pinouts = [
            p for p in graph.sorted_values(graph.pinouts) if p.logical_ref == bus.id
        ]
        if not bus_pinouts:
            continue
        node_order = {eid: idx for idx, eid in enumerate(bus.nodes)}
        by_role: dict[str, list[tuple[str, str, str]]] = {}
        for p in bus_pinouts:
            by_role.setdefault(p.expected_role, []).append((p.ecu_ref, p.connector_id, p.pin))
        for role_list in by_role.values():
            role_list.sort(
                key=lambda item: (node_order.get(item[0], 10_000), item[0], item[1], item[2])
            )

        if bus.bus_type == "AUTOMOTIVE_ETHERNET":
            eth_pins = sorted(
                [(p.ecu_ref, p.connector_id, p.pin) for p in bus_pinouts],
                key=lambda item: (node_order.get(item[0], 10_000), item[0], item[1], item[2]),
            )
            if len(eth_pins) == 2:
                (e1, c1, p1), (e2, c2, p2) = eth_pins
                k1, k2 = f"ecu:{e1}:{c1}:{p1}", f"ecu:{e2}:{c2}:{p2}"
                if not _is_overridden(k1, k2, bus.id):
                    slug = _ID_RE.sub("_", bus.id.removeprefix("bus:"))
                    derived_wires.append(
                        ResolvedWire(
                            wire_id=f"wire:derived.{slug}.eth_pair",
                            harness="hrn:derived_network",
                            from_device=e1,
                            from_connector=c1,
                            from_pin=p1,
                            to_device=e2,
                            to_connector=c2,
                            to_pin=p2,
                            signal=f"{bus.id}:ETH_PAIR",
                            net_key=bus.id,
                            cross_section_mm2=0.35,
                            color="YE/GN",
                            source="derived",
                        )
                    )
            elif len(eth_pins) > 2:
                # Check if explicit harness wires already cover this Ethernet bus
                has_explicit_eth = bus.id in routed_net_graphs
                if not has_explicit_eth:
                    warnings.append(
                        f"[HRN-001] Ethernet bus '{bus.id}' has {len(eth_pins)} ECU pinouts; "
                        "Automotive Ethernet is point-to-point and requires explicit harness wires "
                        "or dedicated switch ports."
                    )
            continue

        # CAN / CAN_FD / LIN daisy-chain per role
        slug = _ID_RE.sub("_", bus.id.removeprefix("bus:"))
        can_h_ids: dict[tuple[str, str], str] = {}
        can_l_ids: dict[tuple[str, str], str] = {}
        pending: list[ResolvedWire] = []

        for role, pins in sorted(by_role.items()):
            for idx in range(len(pins) - 1):
                (e1, c1, p1), (e2, c2, p2) = pins[idx], pins[idx + 1]
                k1, k2 = f"ecu:{e1}:{c1}:{p1}", f"ecu:{e2}:{c2}:{p2}"
                if _is_overridden(k1, k2, bus.id):
                    continue
                wid = f"wire:derived.{slug}.{role.lower()}_{idx + 1}"
                color = "YE" if role == "CAN_H" else "GN" if role == "CAN_L" else "VT"
                rw = ResolvedWire(
                    wire_id=wid,
                    harness="hrn:derived_network",
                    from_device=e1,
                    from_connector=c1,
                    from_pin=p1,
                    to_device=e2,
                    to_connector=c2,
                    to_pin=p2,
                    signal=f"{bus.id}:{role}",
                    net_key=bus.id,
                    cross_section_mm2=0.35,
                    color=color,
                    source="derived",
                )
                pending.append(rw)
                if role == "CAN_H":
                    can_h_ids[(e1, e2)] = wid
                elif role == "CAN_L":
                    can_l_ids[(e1, e2)] = wid

        for rw in pending:
            pair_key = (rw.from_device, rw.to_device)
            if rw.signal.endswith(":CAN_H") and pair_key in can_l_ids:
                rw = rw.model_copy(update={"twisted_with": can_l_ids[pair_key]})
            elif rw.signal.endswith(":CAN_L") and pair_key in can_h_ids:
                rw = rw.model_copy(update={"twisted_with": can_h_ids[pair_key]})
            derived_wires.append(rw)

    # 3. Derive power-feed wires (FuseChannel -> ECU power_in & power_in_redundant)
    for ecu in graph.sorted_values(graph.ecus):
        for suffix, pwr in (("pwr", ecu.power_in), ("pwr_red", ecu.power_in_redundant)):
            if pwr is None:
                continue
            ch = graph.fuse_channels.get(pwr.source_ref)
            pdom = graph.power_domain_of_fuse(pwr.source_ref)
            if ch is None:
                continue
            f_term = ch.output_terminal or ch.id
            has_explicit_pin = pwr.connector_id is not None and pwr.pin is not None
            to_conn = pwr.connector_id or "PWR_IN"
            to_pin = pwr.pin or "1"
            k_from = f"fuse:{ch.id}"
            k_to = f"ecu:{ecu.id}:{to_conn}:{to_pin}"
            if _is_power_overridden(
                ch.id, ecu.id, k_from, k_to, has_explicit_pin=has_explicit_pin
            ):
                continue
            ecu_slug = _ID_RE.sub("_", ecu.id.removeprefix("ecu:"))
            ch_slug = _ID_RE.sub("_", ch.id.removeprefix("pwr:"))
            derived_wires.append(
                ResolvedWire(
                    wire_id=f"wire:derived.{suffix}.{ch_slug}_to_{ecu_slug}",
                    harness="hrn:derived_power",
                    from_device=pdom.id if pdom else "pwr:unknown",
                    from_connector=ch.id,
                    from_pin=f_term,
                    to_device=ecu.id,
                    to_connector=to_conn,
                    to_pin=to_pin,
                    signal=(
                        f"{ch.id}:12V"
                        if pwr.nominal_voltage_v == 12.0
                        else f"{ch.id}:{pwr.nominal_voltage_v:g}V"
                    ),
                    net_key=ch.id,
                    cross_section_mm2=ch.wire_gauge_mm2 if ch.wire_gauge_mm2 else 1.5,
                    color="RD",
                    source="derived",
                )
            )

    # 4. Derive external logical I/O pinout wires
    for p in graph.sorted_values(graph.pinouts):
        if p.logical_ref.startswith("bus:"):
            continue
        k_from = f"ecu:{p.ecu_ref}:{p.connector_id}:{p.pin}"
        k_to = f"external:{p.logical_ref}"
        if _is_overridden(k_from, k_to, p.logical_ref):
            continue
        pslug = _ID_RE.sub("_", p.id.removeprefix("pinout:"))
        derived_wires.append(
            ResolvedWire(
                wire_id=f"wire:derived.io.{pslug}",
                harness="hrn:derived_io",
                from_device=p.ecu_ref,
                from_connector=p.connector_id,
                from_pin=p.pin,
                to_device=f"EXTERNAL:{p.logical_ref}",
                to_connector="EXTERNAL",
                to_pin="1",
                signal=p.logical_ref,
                net_key=p.logical_ref,
                cross_section_mm2=0.5,
                color="BU",
                source="derived",
            )
        )

    all_wires = sorted([*derived_wires, *explicit_wires], key=lambda w: w.wire_id)
    return HarnessExportResult(wires=all_wires, warnings=sorted(warnings))


def render_wire_list_csv(result: HarnessExportResult) -> str:
    """Render deterministic neutral ECAD wire list CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "wire_id",
            "harness",
            "from_device",
            "from_connector",
            "from_pin",
            "to_device",
            "to_connector",
            "to_pin",
            "signal",
            "cross_section_mm2",
            "color",
            "twisted_with",
            "length_mm",
            "source",
        ]
    )
    for w in result.wires:
        writer.writerow(
            [
                w.wire_id,
                w.harness,
                w.from_device,
                w.from_connector,
                w.from_pin,
                w.to_device,
                w.to_connector,
                w.to_pin,
                w.signal,
                f"{w.cross_section_mm2:g}",
                w.color,
                w.twisted_with,
                "" if w.length_mm is None else f"{w.length_mm:g}",
                w.source,
            ]
        )
    return buf.getvalue()


def render_harness_kbl(
    graph: ArchitectureGraph,
    result: HarnessExportResult,
) -> str:
    """Render deterministic VDA KBL 2.4 XML subset importable by Capital / E3 (no timestamps)."""
    kbl_ns = "http://www.prostep.org/Car_electric_container/KBL2.3/KBLSchema"
    nsmap = {"kbl": kbl_ns}
    root = etree.Element(
        f"{{{kbl_ns}}}KBL_container",
        nsmap=nsmap,
        id="kbl_root",
        version_id="2.4",
    )

    # Collect unique connector occurrences and cavities referenced by wires
    conn_cavities: dict[tuple[str, str], set[str]] = {}
    for w in result.wires:
        conn_cavities.setdefault((w.from_device, w.from_connector), set()).add(w.from_pin)
        conn_cavities.setdefault((w.to_device, w.to_connector), set()).add(w.to_pin)

    # 1. Connector_housing master definitions with Slots -> Slot -> Cavities -> Cavity
    housing_ids: dict[tuple[str, str], str] = {}
    slot_def_ids: dict[tuple[str, str], str] = {}
    cav_def_ids: dict[tuple[str, str, str], str] = {}
    for idx, (dev, conn) in enumerate(sorted(conn_cavities), start=1):
        hid = f"ch_{idx}"
        sid = f"slot_{idx}"
        housing_ids[(dev, conn)] = hid
        slot_def_ids[(dev, conn)] = sid
        ch_el = etree.SubElement(root, "Connector_housing", id=hid)
        etree.SubElement(ch_el, "Part_number").text = f"{dev}:{conn}"
        etree.SubElement(ch_el, "Company_name").text = graph.config.project_name
        etree.SubElement(ch_el, "Version").text = "1"
        etree.SubElement(ch_el, "Abbreviation").text = conn
        etree.SubElement(ch_el, "Housing_type").text = (
            "SPLICE" if conn == "SPLICE" else "CONNECTOR"
        )
        pins = sorted(conn_cavities[(dev, conn)])
        slots_el = etree.SubElement(ch_el, "Slots")
        slot_el = etree.SubElement(slots_el, "Slot", id=sid)
        etree.SubElement(slot_el, "Id").text = "S1"
        etree.SubElement(slot_el, "Number_of_cavities").text = str(len(pins))
        cavs_el = etree.SubElement(slot_el, "Cavities")
        for c_idx, pin in enumerate(pins, start=1):
            cdid = f"cav_def_{idx}_{c_idx}"
            cav_def_ids[(dev, conn, pin)] = cdid
            cav_def_el = etree.SubElement(cavs_el, "Cavity", id=cdid)
            etree.SubElement(cav_def_el, "Cavity_number").text = pin

    # 2. General_wire master definitions with structured dimensions and colour
    wire_part_ids: dict[tuple[float, str], str] = {}
    wire_specs = sorted({(w.cross_section_mm2, w.color or "BK") for w in result.wires})
    for idx, (cs, col) in enumerate(wire_specs, start=1):
        wpid = f"gw_{idx}"
        wire_part_ids[(cs, col)] = wpid
        gw_el = etree.SubElement(root, "General_wire", id=wpid)
        etree.SubElement(gw_el, "Part_number").text = f"FLRY-{cs:g}-{col}"
        etree.SubElement(gw_el, "Company_name").text = graph.config.project_name
        etree.SubElement(gw_el, "Version").text = "1"
        etree.SubElement(gw_el, "Wire_type").text = "SINGLE_CORE"
        csa_el = etree.SubElement(gw_el, "Cross_section_area")
        etree.SubElement(csa_el, "Value_component").text = f"{cs:g}"
        etree.SubElement(csa_el, "Unit_component").text = "unit_mm2"
        od_mm = round(2.0 * math.sqrt(cs / math.pi) + 0.6, 2)
        od_el = etree.SubElement(gw_el, "Outside_diameter")
        etree.SubElement(od_el, "Value_component").text = f"{od_mm:g}"
        etree.SubElement(od_el, "Unit_component").text = "unit_mm"
        col_el = etree.SubElement(gw_el, "Wire_colour")
        etree.SubElement(col_el, "Colour_type").text = "basic"
        etree.SubElement(col_el, "Colour_value").text = col

    # 3. Harness assembly element (grouped: Connector_occurrence -> Wire_occurrence -> Connection)
    hrn_el = etree.SubElement(root, "Harness", id="hrn_vehicle")
    etree.SubElement(hrn_el, "Part_number").text = f"{graph.config.project_name}_harness"
    etree.SubElement(hrn_el, "Company_name").text = graph.config.project_name
    etree.SubElement(hrn_el, "Version").text = "1"

    # 3a. ALL Connector_occurrence elements
    cav_occ_ids: dict[tuple[str, str, str], str] = {}
    for idx, (dev, conn) in enumerate(sorted(conn_cavities), start=1):
        coid = f"co_{idx}"
        co_el = etree.SubElement(hrn_el, "Connector_occurrence", id=coid)
        etree.SubElement(co_el, "Id").text = f"{dev}.{conn}"
        etree.SubElement(co_el, "Part").text = housing_ids[(dev, conn)]
        slots_occ_el = etree.SubElement(co_el, "Slots")
        slot_occ_el = etree.SubElement(slots_occ_el, "Slot_occurrence", id=f"so_{idx}")
        etree.SubElement(slot_occ_el, "Part").text = slot_def_ids[(dev, conn)]
        cavs_occ_el = etree.SubElement(slot_occ_el, "Cavities")
        cp_el = etree.SubElement(co_el, "Contact_points", id=f"cp_{idx}")
        for c_idx, pin in enumerate(sorted(conn_cavities[(dev, conn)]), start=1):
            cavid = f"cav_{idx}_{c_idx}"
            cav_occ_ids[(dev, conn, pin)] = cavid
            cav_el = etree.SubElement(cavs_occ_el, "Cavity_occurrence", id=cavid)
            etree.SubElement(cav_el, "Cavity_number").text = pin
            etree.SubElement(cav_el, "Part").text = cav_def_ids[(dev, conn, pin)]
            etree.SubElement(cp_el, "Contact_point").text = cavid

    # 3b. ALL Wire_occurrence elements (never interleaved with Connection)
    wire_occ_by_id: dict[str, str] = {
        w.wire_id: f"wo_{w_idx}" for w_idx, w in enumerate(result.wires, start=1)
    }
    for w_idx, w in enumerate(result.wires, start=1):
        woid = f"wo_{w_idx}"
        wo_el = etree.SubElement(hrn_el, "Wire_occurrence", id=woid)
        etree.SubElement(wo_el, "Wire_number").text = w.wire_id
        etree.SubElement(wo_el, "Part").text = wire_part_ids[
            (w.cross_section_mm2, w.color or "BK")
        ]
        wcol_el = etree.SubElement(wo_el, "Wire_colour")
        etree.SubElement(wcol_el, "Colour_type").text = "basic"
        etree.SubElement(wcol_el, "Colour_value").text = w.color or "BK"
        if w.length_mm is not None:
            li_el = etree.SubElement(wo_el, "Length_information")
            etree.SubElement(li_el, "Length_type").text = "DMU"
            lv_el = etree.SubElement(li_el, "Length_value")
            etree.SubElement(lv_el, "Value_component").text = f"{w.length_mm:g}"
            etree.SubElement(lv_el, "Unit_component").text = "unit_mm"
        if w.twisted_with:
            tw_ref = wire_occ_by_id.get(w.twisted_with)
            if tw_ref is not None:
                etree.SubElement(wo_el, "Twisted_with").text = tw_ref

    # 3c. ALL Connection elements
    for w_idx, w in enumerate(result.wires, start=1):
        woid = f"wo_{w_idx}"
        conn_el = etree.SubElement(hrn_el, "Connection", id=f"conn_{w_idx}")
        etree.SubElement(conn_el, "Id").text = w.wire_id
        etree.SubElement(conn_el, "Signal_name").text = w.signal
        etree.SubElement(conn_el, "Wire").text = woid

        ext_from = etree.SubElement(conn_el, "Extremities", id=f"ext_{w_idx}_a")
        etree.SubElement(ext_from, "Position_on_wire").text = "0.0"
        etree.SubElement(ext_from, "Contact_point").text = cav_occ_ids[
            (w.from_device, w.from_connector, w.from_pin)
        ]

        ext_to = etree.SubElement(conn_el, "Extremities", id=f"ext_{w_idx}_b")
        etree.SubElement(ext_to, "Position_on_wire").text = (
            f"{w.length_mm:g}" if w.length_mm is not None else "1.0"
        )
        etree.SubElement(ext_to, "Contact_point").text = cav_occ_ids[
            (w.to_device, w.to_connector, w.to_pin)
        ]

    # 4. SI Unit definitions referenced by Unit_component elements
    unit_mm = etree.SubElement(root, "Unit", id="unit_mm")
    etree.SubElement(unit_mm, "Si_unit_name").text = "metre"
    etree.SubElement(unit_mm, "Si_prefix").text = "milli"

    unit_mm2 = etree.SubElement(root, "Unit", id="unit_mm2")
    etree.SubElement(unit_mm2, "Si_unit_name").text = "square_metre"
    etree.SubElement(unit_mm2, "Si_prefix").text = "milli"

    xml_bytes = etree.tostring(
        root,
        pretty_print=True,
        xml_declaration=True,
        encoding="UTF-8",
    )
    return xml_bytes.decode("utf-8")


def export_harness(
    graph: ArchitectureGraph,
    out_dir: Path,
) -> tuple[list[Path], list[str]]:
    """Export deterministic `wire_list.csv` and `harness.kbl` into `out_dir`."""
    if is_native_architecture_schema(graph.config.schema_version):
        return (
            [],
            [
                "Detailed electrical harness export (wire_list.csv / harness.kbl) is "
                "disabled for Schema 1.2+ projects (ADR 0013)."
            ],
        )
    out_dir.mkdir(parents=True, exist_ok=True)
    result = derive_wires(graph)
    csv_path = out_dir / "wire_list.csv"
    csv_path.write_text(render_wire_list_csv(result), encoding="utf-8")
    kbl_path = out_dir / "harness.kbl"
    kbl_path.write_text(render_harness_kbl(graph, result), encoding="utf-8")
    return [csv_path, kbl_path], result.warnings
