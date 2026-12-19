"""Hardware BOM resource accounting, known/unknown cost separation, and dedup (HW03, ADR 0052).

Engineering invariants:
- HW03-AC1: Adding a network enumerates endpoints and newly added hardware device counts.
- HW03-AC2: Missing unit prices are strictly listed under `unknown_items` and separated from
  `known_subtotal_by_currency` — never substituted with `0`.
- HW03-AC3: Changing one catalog item's unit price recomputes strictly dependent cost lines.
- HW03-AC4: Shared hardware (`shared_unit=True` or duplicate references to the same physical
  instance) is deduplicated and never double-counted.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from arction.core.graph import ArchitectureGraph
from arction.schema.topology import BomCatalogItem


@dataclass(frozen=True)
class BomLineItem:
    """Computed hardware BOM line item for a single catalog entry."""

    bom_id: str
    name: str
    part_number: str
    part_version: str
    category: str
    estimate_source: str
    shared_unit: bool
    currency: str
    unit_cost: float | None
    weight_g: float | None
    raw_reference_count: int
    counted_quantity: int
    deduplicated: bool
    line_cost: float | None
    line_weight_g: float | None
    referencing_entities: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "bom_id": self.bom_id,
            "name": self.name,
            "part_number": self.part_number,
            "part_version": self.part_version,
            "category": self.category,
            "estimate_source": self.estimate_source,
            "shared_unit": self.shared_unit,
            "currency": self.currency,
            "unit_cost": self.unit_cost,
            "weight_g": self.weight_g,
            "raw_reference_count": self.raw_reference_count,
            "counted_quantity": self.counted_quantity,
            "deduplicated": self.deduplicated,
            "line_cost": self.line_cost,
            "line_weight_g": self.line_weight_g,
            "referencing_entities": list(self.referencing_entities),
        }


@dataclass(frozen=True)
class NetworkHardwareSummary:
    """Endpoint and hardware component inventory for a single network bus (HW03-AC1)."""

    bus_id: str
    bus_name: str
    bus_type: str
    endpoints: tuple[str, ...]
    endpoint_count: int
    wire_length_m: float | None
    wire_cross_section_mm2: float | None
    bom_items: tuple[dict[str, Any], ...] = ()
    known_subtotal_by_currency: dict[str, float] = field(default_factory=dict)
    unknown_items: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "bus_id": self.bus_id,
            "bus_name": self.bus_name,
            "bus_type": self.bus_type,
            "endpoints": list(self.endpoints),
            "endpoint_count": self.endpoint_count,
            "wire_length_m": self.wire_length_m,
            "wire_cross_section_mm2": self.wire_cross_section_mm2,
            "bom_items": list(self.bom_items),
            "known_subtotal_by_currency": dict(self.known_subtotal_by_currency),
            "unknown_items": list(self.unknown_items),
        }


@dataclass
class BomAnalysisReport:
    """Complete deterministic hardware BOM cost, wire, and weight analysis."""

    line_items: list[BomLineItem] = field(default_factory=list)
    known_subtotal_by_currency: dict[str, float] = field(default_factory=dict)
    unknown_items: list[dict[str, Any]] = field(default_factory=list)
    unknown_weight_items: list[str] = field(default_factory=list)
    total_wire_length_m: float = 0.0
    total_weight_g: float = 0.0
    entity_weight_g: float = 0.0
    bom_weight_g: float = 0.0
    networks: list[NetworkHardwareSummary] = field(default_factory=list)
    unreferenced_catalog_items: list[str] = field(default_factory=list)

    @property
    def has_unknown_costs(self) -> bool:
        return bool(self.unknown_items)

    def to_dict(self) -> dict[str, Any]:
        return {
            "line_items": [item.to_dict() for item in self.line_items],
            "known_subtotal_by_currency": dict(self.known_subtotal_by_currency),
            "unknown_items": list(self.unknown_items),
            "has_unknown_costs": self.has_unknown_costs,
            "unknown_weight_items": list(self.unknown_weight_items),
            "total_wire_length_m": round(self.total_wire_length_m, 4),
            "total_weight_g": round(self.total_weight_g, 4),
            "entity_weight_g": round(self.entity_weight_g, 4),
            "bom_weight_g": round(self.bom_weight_g, 4),
            "networks": [n.to_dict() for n in self.networks],
            "unreferenced_catalog_items": list(self.unreferenced_catalog_items),
        }


def _collect_entity_bom_refs(graph: ArchitectureGraph) -> tuple[dict[str, list[str]], float, float]:
    """Return `(bom_id -> sorted distinct entity IDs, total_wire_m, entity_weight_g)`."""
    refs_by_bom: dict[str, set[str]] = {}
    raw_counts: dict[str, int] = {}
    total_wire_m = 0.0
    entity_weight_g = 0.0

    def _visit(
        entity_id: str,
        bom_refs: list[str],
        wire_length_m: float | None,
        weight_g: float | None,
    ) -> None:
        nonlocal total_wire_m, entity_weight_g
        if wire_length_m is not None:
            total_wire_m += float(wire_length_m)
        if weight_g is not None:
            entity_weight_g += float(weight_g)
        for bid in bom_refs:
            raw_counts[bid] = raw_counts.get(bid, 0) + 1
            refs_by_bom.setdefault(bid, set()).add(entity_id)

    for ecu in graph.sorted_values(graph.ecus):
        _visit(ecu.id, list(ecu.bom_refs), ecu.wire_length_m, ecu.weight_g)
    for bus in graph.sorted_values(graph.buses):
        _visit(bus.id, list(bus.bom_refs), bus.wire_length_m, bus.weight_g)
    for link in graph.sorted_values(graph.ethernet_links):
        _visit(link.id, list(link.bom_refs), link.wire_length_m, link.weight_g)
    for pdom in graph.sorted_values(graph.power_domains):
        _visit(pdom.id, list(pdom.bom_refs), pdom.wire_length_m, pdom.weight_g)

    ordered: dict[str, list[str]] = {bid: sorted(owners) for bid, owners in refs_by_bom.items()}
    return ordered, total_wire_m, entity_weight_g


def _network_bom_summary(
    graph: ArchitectureGraph,
    bus_id: str,
) -> NetworkHardwareSummary:
    bus = graph.buses[bus_id]
    endpoints = tuple(sorted(dict.fromkeys(bus.nodes)))
    # Collect BOM items on the bus and transceiver/connector items on its endpoints
    counts_by_bom: dict[str, list[str]] = {}
    for bid in dict.fromkeys(bus.bom_refs):
        if bid in graph.bom_catalog:
            counts_by_bom.setdefault(bid, []).append(bus.id)
    for ecu_id in endpoints:
        ecu = graph.ecus.get(ecu_id)
        if ecu is None:
            continue
        for bid in dict.fromkeys(ecu.bom_refs):
            item = graph.bom_catalog.get(bid)
            if item is not None and item.category in {"transceiver", "connector", "harness"}:
                counts_by_bom.setdefault(bid, []).append(ecu.id)

    bom_rows: list[dict[str, Any]] = []
    known_sub: dict[str, float] = {}
    unknown_ids: list[str] = []
    for bid in sorted(counts_by_bom):
        item = graph.bom_catalog[bid]
        owners = sorted(set(counts_by_bom[bid]))
        qty = 1 if item.shared_unit else len(owners)
        line_cost = round(float(item.unit_cost) * qty, 4) if item.unit_cost is not None else None
        if line_cost is not None:
            known_sub[item.currency] = round(known_sub.get(item.currency, 0.0) + line_cost, 4)
        else:
            unknown_ids.append(bid)
        bom_rows.append(
            {
                "bom_id": bid,
                "part_number": item.part_number,
                "category": item.category,
                "quantity": qty,
                "shared_unit": item.shared_unit,
                "unit_cost": item.unit_cost,
                "currency": item.currency,
                "line_cost": line_cost,
                "owners": owners,
            }
        )

    return NetworkHardwareSummary(
        bus_id=bus.id,
        bus_name=bus.name,
        bus_type=bus.bus_type,
        endpoints=endpoints,
        endpoint_count=len(endpoints),
        wire_length_m=bus.wire_length_m,
        wire_cross_section_mm2=bus.wire_cross_section_mm2,
        bom_items=tuple(bom_rows),
        known_subtotal_by_currency=known_sub,
        unknown_items=tuple(sorted(set(unknown_ids))),
    )


def analyze_bom(graph: ArchitectureGraph) -> BomAnalysisReport:
    """Compute hardware BOM quantities, known/unknown cost subtotals, wire length, and weight."""
    refs_by_bom, total_wire_m, entity_weight_g = _collect_entity_bom_refs(graph)

    # Compute raw reference counts (including duplicates on same entity) for dedup transparency
    raw_ref_counts: dict[str, int] = {}
    for ecu in graph.ecus.values():
        for bid in ecu.bom_refs:
            raw_ref_counts[bid] = raw_ref_counts.get(bid, 0) + 1
    for bus in graph.buses.values():
        for bid in bus.bom_refs:
            raw_ref_counts[bid] = raw_ref_counts.get(bid, 0) + 1
    for link in graph.ethernet_links.values():
        for bid in link.bom_refs:
            raw_ref_counts[bid] = raw_ref_counts.get(bid, 0) + 1
    for pdom in graph.power_domains.values():
        for bid in pdom.bom_refs:
            raw_ref_counts[bid] = raw_ref_counts.get(bid, 0) + 1

    line_items: list[BomLineItem] = []
    known_subtotal: dict[str, float] = {}
    unknown_items: list[dict[str, Any]] = []
    unknown_weight_items: list[str] = []
    unreferenced: list[str] = []
    bom_weight_g = 0.0

    for item in graph.sorted_values(graph.bom_catalog):
        owners = refs_by_bom.get(item.id, [])
        raw_count = raw_ref_counts.get(item.id, 0)
        if not owners:
            unreferenced.append(item.id)
            continue
        # HW03-AC4: shared_unit items and duplicate refs on the same owner never double-count
        distinct_owner_count = len(owners)
        counted_qty = 1 if item.shared_unit else distinct_owner_count
        deduped = (item.shared_unit and distinct_owner_count > 1) or (raw_count > counted_qty)

        line_cost: float | None = None
        if item.unit_cost is not None:
            line_cost = round(float(item.unit_cost) * counted_qty, 4)
            known_subtotal[item.currency] = round(
                known_subtotal.get(item.currency, 0.0) + line_cost, 4
            )
        else:
            unknown_items.append(
                {
                    "bom_id": item.id,
                    "name": item.name,
                    "part_number": item.part_number,
                    "category": item.category,
                    "quantity": counted_qty,
                    "currency": item.currency,
                    "referencing_entities": owners,
                    "reason": "missing_unit_cost",
                }
            )

        line_weight: float | None = None
        if item.weight_g is not None:
            line_weight = round(float(item.weight_g) * counted_qty, 4)
            bom_weight_g += line_weight
        else:
            unknown_weight_items.append(item.id)

        line_items.append(
            BomLineItem(
                bom_id=item.id,
                name=item.name,
                part_number=item.part_number,
                part_version=item.part_version,
                category=item.category,
                estimate_source=item.estimate_source,
                shared_unit=item.shared_unit,
                currency=item.currency,
                unit_cost=item.unit_cost,
                weight_g=item.weight_g,
                raw_reference_count=raw_count,
                counted_quantity=counted_qty,
                deduplicated=deduped,
                line_cost=line_cost,
                line_weight_g=line_weight,
                referencing_entities=tuple(owners),
            )
        )

    networks = [_network_bom_summary(graph, bus.id) for bus in graph.sorted_values(graph.buses)]

    return BomAnalysisReport(
        line_items=line_items,
        known_subtotal_by_currency=dict(sorted(known_subtotal.items())),
        unknown_items=unknown_items,
        unknown_weight_items=sorted(unknown_weight_items),
        total_wire_length_m=round(total_wire_m, 4),
        total_weight_g=round(entity_weight_g + bom_weight_g, 4),
        entity_weight_g=round(entity_weight_g, 4),
        bom_weight_g=round(bom_weight_g, 4),
        networks=networks,
        unreferenced_catalog_items=sorted(unreferenced),
    )


def compare_bom_network_addition(
    base_graph: ArchitectureGraph,
    head_graph: ArchitectureGraph,
    bus_id: str,
) -> dict[str, Any]:
    """Compare BOM deltas when a new network `bus_id` is added (HW03-AC1)."""
    base_bom = analyze_bom(base_graph)
    head_bom = analyze_bom(head_graph)
    base_qty = {item.bom_id: item.counted_quantity for item in base_bom.line_items}
    head_items = {item.bom_id: item for item in head_bom.line_items}

    added_devices: list[dict[str, Any]] = []
    for bid, h_item in sorted(head_items.items()):
        delta_qty = h_item.counted_quantity - base_qty.get(bid, 0)
        if delta_qty > 0:
            added_devices.append(
                {
                    "bom_id": bid,
                    "part_number": h_item.part_number,
                    "category": h_item.category,
                    "added_quantity": delta_qty,
                    "unit_cost": h_item.unit_cost,
                    "currency": h_item.currency,
                    "added_cost": (
                        round(float(h_item.unit_cost) * delta_qty, 4)
                        if h_item.unit_cost is not None
                        else None
                    ),
                }
            )

    net_summary = next((n for n in head_bom.networks if n.bus_id == bus_id), None)
    cost_deltas: dict[str, float] = {}
    all_currencies = sorted(
        set(base_bom.known_subtotal_by_currency) | set(head_bom.known_subtotal_by_currency)
    )
    for cur in all_currencies:
        cost_deltas[cur] = round(
            head_bom.known_subtotal_by_currency.get(cur, 0.0)
            - base_bom.known_subtotal_by_currency.get(cur, 0.0),
            4,
        )

    return {
        "bus_id": bus_id,
        "endpoints": list(net_summary.endpoints) if net_summary else [],
        "endpoint_count": net_summary.endpoint_count if net_summary else 0,
        "added_devices": added_devices,
        "known_cost_delta_by_currency": cost_deltas,
        "wire_length_delta_m": round(
            head_bom.total_wire_length_m - base_bom.total_wire_length_m, 4
        ),
        "weight_delta_g": round(head_bom.total_weight_g - base_bom.total_weight_g, 4),
        "unknown_items": list(head_bom.unknown_items),
    }


def _bom_item_ref_check(item: BomCatalogItem) -> str:
    return item.id
