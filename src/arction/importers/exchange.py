"""Single-source format support matrix and loss-aware ExchangeReport (NET11, ADR 0038)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

ExchangeFormat = Literal["dbc", "ldf", "arxml", "reqif"]
ExchangeDirection = Literal["import", "export"]


@dataclass
class ExchangeIssue:
    """Explicit unsupported field or lossy conversion encountered during format exchange."""

    source_path: str
    field: str
    reason: str
    value_preview: str = ""

    def to_dict(self) -> dict[str, str]:
        out: dict[str, str] = {
            "source_path": self.source_path,
            "field": self.field,
            "reason": self.reason,
        }
        if self.value_preview:
            out["value_preview"] = self.value_preview
        return out


@dataclass
class ExchangeReport:
    """Structured transparency report for DBC, LDF, and ARXML import/export (ADR 0038)."""

    format: ExchangeFormat
    version: str
    direction: ExchangeDirection
    mapped_entities: dict[str, int] = field(default_factory=dict)
    unsupported_fields: list[ExchangeIssue] = field(default_factory=list)
    lossy_conversions: list[ExchangeIssue] = field(default_factory=list)
    conflicts: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    written_files: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "format": self.format,
            "version": self.version,
            "direction": self.direction,
            "mapped_entities": dict(self.mapped_entities),
            "unsupported_fields": [item.to_dict() for item in self.unsupported_fields],
            "lossy_conversions": [item.to_dict() for item in self.lossy_conversions],
            "conflicts": list(self.conflicts),
            "warnings": list(self.warnings),
            "written_files": list(self.written_files),
        }


FORMAT_SUPPORT_MATRIX: dict[str, dict[str, Any]] = {
    "dbc": {
        "name": "Vector DBC",
        "extensions": [".dbc"],
        "versions": ["CAN", "CAN_FD"],
        "directions": ["import", "export"],
        "supported_fields": [
            "bus_type (CAN / CAN_FD)",
            "ECU nodes (BU_)",
            "message CAN ID (11-bit standard & 29-bit extended)",
            "message DLC (0..8 CAN, valid CAN-FD DLCs up to 64)",
            "message cycle_time_ms (GenMsgCycleTime) & send_type (GenMsgSendType)",
            "signal start_bit, bit_length, byte_order (intel / motorola), signedness, float32/64",
            "signal scale, offset, min, max, unit, initial_value (GenSigStartValue), enums (VAL_)",
            "frame TX/RX ECU bindings",
            "basic signal multiplexing (M / m<switch_value>)",
        ],
        "unsupported_fields": [
            "EV_ environment variables",
            "SG_MUL_VAL_ extended multi-level multiplexing ranges",
            "SIG_GROUP_ signal groups",
            "BO_TX_BU_ multi-transmitter overrides",
            "custom vendor BA_ attributes outside Arction mapping",
            "CAT_ / FILTER display metadata",
        ],
    },
    "ldf": {
        "name": "LIN Description File (LDF)",
        "extensions": [".ldf"],
        "versions": ["2.1", "2.2"],
        "directions": ["import", "export"],
        "supported_fields": [
            "LIN_protocol_version (2.1 / 2.2)",
            "LIN_speed -> exact integer bitrate_bps (e.g. 19.2 kbps <-> 19200 bit/s)",
            "Nodes (Master -> lin_master_ref, Slaves -> bus.nodes)",
            "Signals (bit_length, initial_value, publisher, subscribers)",
            "Frames (LIN PID 0..59, DLC 1..8, little-endian signal bit offsets)",
            "Schedule_tables (ordered unconditional & diagnostic slots with delay_ms)",
            "Signal_encoding_types (physical_value scale/offset/min/max/unit, logical_value enums)",
            "Signal_representation bindings",
        ],
        "unsupported_fields": [
            "Event_triggered_frames",
            "Sporadic_frames",
            "Diagnostic_signals / Diagnostic_frames raw definitions",
            "Node_composition / Composite definitions",
            "Signal_groups",
            "Node_attributes slave protocol parameters (NAD, product_id, P2_min, ST_min)",
            "bcd_value / ascii_value signal encodings",
        ],
    },
    "arxml": {
        "name": "AUTOSAR System Extract ARXML",
        "extensions": [".arxml"],
        "versions": [
            "r20-11",
            "r21-11",
            "r22-11",
            "r23-11",
            "r24-11",
            "r25-11",
            "r26-11",
        ],
        "directions": ["import", "export"],
        "supported_fields": [
            "CAN / CAN-FD / LIN / Ethernet clusters and baudrates",
            "ECU-INSTANCE nodes, Ethernet ports, switches, and physical links",
            "Frames, I-SIGNAL-I-PDUs, I-SIGNALS, bit positions, and byte orders",
            "COMPU-METHOD linear/texttable scaling, bounds, enums, and UNITs",
            "SWC logical components, ports, and SWC-TO-ECU-MAPPING allocations",
            "SOME/IP ServiceInterfaces (methods, events, fields, datatypes, VLAN/port bindings)",
        ],
        "unsupported_fields": [
            "FLEXRAY-CLUSTER / J1939-CLUSTER",
            "SECOC-CRYPTO-SERVICE-MAPPING / SecOC authenticator metadata",
            "CONTAINED-I-PDU-PROPS / MULTIPLEXED-I-PDU dynamic containers",
            "TIMING-EXTENSION / TDE timing chains",
            "DIAGNOSTIC-CONTRIBUTION-SET / DCM / DEM definitions",
            "E2E-PROFILE-CONFIGURATION-SET custom vendor extensions",
        ],
    },
    "reqif": {
        "name": "OMG ReqIF 1.2",
        "extensions": [".reqif", ".xml"],
        "versions": ["1.2"],
        "directions": ["import", "export"],
        "supported_fields": [
            "SPEC-OBJECTS (IDENTIFIER -> external_id, Name/Title -> title, Text -> description)",
            "SPEC-OBJECT-TYPE -> external_type / kind",
            "DATATYPE-DEFINITION-ENUMERATION & ENUM-VALUE -> external_enum_values, ASIL, status",
            "SPECIFICATIONS / SPEC-HIERARCHY parent-child tree -> parent_ref",
            "SPEC-RELATIONS & SPEC-RELATION-TYPE -> external_relations (with target_req_ref)",
            "Deterministic external_id matching (idempotent sync, suspect flag, no silent delete)",
        ],
        "unsupported_fields": [
            "TOOL-EXTENSIONS vendor-private metadata blocks",
            "Embedded binary attachments / OLE objects inside XHTML",
            "Rich XHTML tables/styling beyond plain-text extraction",
            "ACCESS-POLICIES / ReqIF tool permissions",
        ],
    },
}


def get_format_support_matrix() -> dict[str, dict[str, Any]]:
    """Return a copy of the machine-readable format support matrix."""
    return {
        fmt: {
            **spec,
            "extensions": list(spec["extensions"]),
            "versions": list(spec["versions"]),
            "directions": list(spec["directions"]),
            "supported_fields": list(spec["supported_fields"]),
            "unsupported_fields": list(spec["unsupported_fields"]),
        }
        for fmt, spec in FORMAT_SUPPORT_MATRIX.items()
    }
