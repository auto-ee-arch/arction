"""Built-in, read-only safety mechanism template catalog (SAF03, ADR 0040).

Templates are immutable Python data (frozen dataclasses inside a ``MappingProxyType``) and
are never written anywhere. Instantiating a template deep-copies its fields into a plain
dict that the editor stores in the project's ``safety/`` YAML with ``template_ref`` and
``template_version``; editing that instance can never alter the catalog or another project.

Local template packs (YAML/JSON) are validated and returned on demand. They are not cached
or persisted globally: every call re-reads the file the user selected.

Indicative diagnostic coverage levels (``low``/``medium``/``high``) follow the
ISO 26262-5:2018 Annex D categories. They are review hints only: instances never receive a
``diagnostic_coverage_pct`` from a template, and the levels are never FMEDA inputs.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any, Literal

from pydantic import Field, ValidationError, field_validator
from ruamel.yaml import YAML
from ruamel.yaml.error import YAMLError

from arction.schema.common import StrictModel

BUILTIN_CATALOG_ID = "arction.builtin"
BUILTIN_CATALOG_VERSION = "1.0.0"
MAX_PACK_BYTES = 1_048_576
MAX_PACK_TEMPLATES = 500

DcLevel = Literal["low", "medium", "high"]
_TEMPLATE_ID_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
_VERSION_RE = re.compile(r"^\d+\.\d+(\.\d+)?$")


@dataclass(frozen=True)
class MechanismTemplate:
    """Immutable template; ``instance_data`` returns an independent deep copy."""

    template_id: str
    version: str
    name: str
    mechanism_type: str
    description: str
    protects: tuple[str, ...] = ()
    detects: tuple[str, ...] = ()
    indicative_dc: DcLevel = "medium"
    safe_state: str = ""
    reference: str = ""
    source: str = BUILTIN_CATALOG_ID
    parameters: tuple[tuple[str, str], ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        return {
            "template_id": self.template_id,
            "version": self.version,
            "name": self.name,
            "mechanism_type": self.mechanism_type,
            "description": self.description,
            "protects": list(self.protects),
            "detects": list(self.detects),
            "indicative_dc": self.indicative_dc,
            "safe_state": self.safe_state,
            "reference": self.reference,
            "source": self.source,
            "parameters": [{"name": k, "description": v} for k, v in self.parameters],
        }

    def instance_data(self, mechanism_id: str) -> dict[str, Any]:
        """Fresh SafetyMechanism data (plain, mutable, unrelated to this template)."""
        data: dict[str, Any] = {
            "id": mechanism_id,
            "name": self.name,
            "template_ref": self.template_id,
            "template_version": self.version,
            "mechanism_type": self.mechanism_type,
            "description": self.description,
            "status": "planned",
        }
        if self.safe_state:
            data["safe_state"] = self.safe_state
        return data


_ANNEX_D = "ISO 26262-5:2018 Annex D"

_BUILTIN: tuple[MechanismTemplate, ...] = (
    MechanismTemplate(
        "arction.watchdog_window",
        "1.0.0",
        "Windowed watchdog",
        "watchdog",
        "External windowed watchdog with independent time base triggered from the "
        "application; resets or de-energizes outputs on missing or early triggers.",
        protects=("ecu", "comp"),
        detects=("loss_of_function", "omission", "stuck"),
        indicative_dc="medium",
        safe_state="Outputs de-energized after watchdog reset",
        reference=_ANNEX_D + " (processing units: watchdog with separate time base and window)",
        parameters=(("window_ms", "Open trigger window"), ("timeout_ms", "Reset timeout")),
    ),
    MechanismTemplate(
        "arction.alive_supervision",
        "1.0.0",
        "Heartbeat / alive supervision",
        "heartbeat",
        "Receiver or supervisor monitors a periodic heartbeat (alive indication) of a remote "
        "node or task and reacts when it is missing or out of tolerance.",
        protects=("ecu", "comp"),
        detects=("loss_of_function", "omission"),
        indicative_dc="medium",
        reference=_ANNEX_D + " (program sequence / alive monitoring)",
        parameters=(("heartbeat_period_ms", "Expected heartbeat period"),),
    ),
    MechanismTemplate(
        "arction.e2e_receiver_check",
        "1.0.0",
        "E2E receiver check",
        "e2e",
        "AUTOSAR E2E receiver check (CRC, sequence counter, data ID and timeout) evaluated "
        "by the consumer before using safety-relevant data.",
        protects=("sig", "frm", "bus"),
        detects=("corruption", "loss", "repetition", "delay", "masquerade"),
        indicative_dc="high",
        reference=_ANNEX_D + " (communication: information redundancy, frame counter and "
        "timeout monitoring combined); AUTOSAR E2E Protocol Specification",
        parameters=(("profile", "E2E profile"), ("timeout_ms", "Reception timeout")),
    ),
    MechanismTemplate(
        "arction.crc_alive_counter",
        "1.0.0",
        "CRC and alive counter",
        "crc_counter",
        "Message CRC plus rolling alive counter checked by every receiver.",
        protects=("sig", "frm"),
        detects=("corruption", "repetition", "loss"),
        indicative_dc="medium",
        reference=_ANNEX_D + " (communication: information redundancy, frame counter)",
    ),
    MechanismTemplate(
        "arction.timeout_monitoring",
        "1.0.0",
        "Reception timeout monitoring",
        "timeout",
        "Receiver ages out data when the cyclic message is not received within its timeout "
        "and switches to a defined substitute value or degraded mode.",
        protects=("frm", "sig", "route"),
        detects=("loss", "delay", "gateway_loss"),
        indicative_dc="medium",
        safe_state="Substitute value or degraded mode",
        reference=_ANNEX_D + " (communication: timeout monitoring)",
        parameters=(("timeout_ms", "Reception timeout"),),
    ),
    MechanismTemplate(
        "arction.range_plausibility",
        "1.0.0",
        "Range and plausibility check",
        "plausibility",
        "Checks values against physical range, gradient and cross-signal plausibility before "
        "use; rejects or substitutes implausible values.",
        protects=("sig", "comp"),
        detects=("out_of_range", "implausible", "drift"),
        indicative_dc="medium",
        reference=_ANNEX_D + " (sensors: plausibility check)",
    ),
    MechanismTemplate(
        "arction.dual_channel_comparison",
        "1.0.0",
        "Dual-channel comparison",
        "dual_channel",
        "Two independent channels compute or measure the same quantity; a comparator "
        "detects disagreement and triggers the safe state.",
        protects=("comp", "ecu", "sig"),
        detects=("wrong_value", "loss_of_function"),
        indicative_dc="high",
        reference=_ANNEX_D + " (hardware redundancy with comparison)",
    ),
    MechanismTemplate(
        "arction.independent_torque_monitor",
        "1.0.0",
        "Independent torque monitor",
        "torque_monitor",
        "Independent monitoring level recomputes permissible torque from diverse inputs and "
        "limits or cuts actuator torque on deviation (E-Gas style level 2/3 concept).",
        protects=("comp", "ecu"),
        detects=("excessive_torque", "unintended_acceleration", "wrong_value"),
        indicative_dc="medium",
        safe_state="Torque limited or zero torque",
    ),
    MechanismTemplate(
        "arction.redundant_power_supply",
        "1.0.0",
        "Redundant power supply",
        "redundant_power",
        "Independent secondary supply branch with monitored switchover and isolation of the "
        "failed primary branch; return paths are verified separately.",
        protects=("pwr", "ecu"),
        detects=("loss", "open", "short"),
        indicative_dc="medium",
        safe_state="Safety-relevant loads supplied from the reserve branch",
    ),
    MechanismTemplate(
        "arction.voltage_monitoring",
        "1.0.0",
        "Supply voltage monitoring",
        "voltage_monitor",
        "Over- and under-voltage supervision of the supply with defined reaction when the "
        "voltage leaves the operating range.",
        protects=("pwr", "ecu"),
        detects=("over_voltage", "under_voltage", "loss"),
        indicative_dc="low",
        reference=_ANNEX_D + " (power supply: voltage or current control)",
    ),
    MechanismTemplate(
        "arction.memory_ecc",
        "1.0.0",
        "Memory ECC",
        "memory_ecc",
        "Error detection and correction code on RAM/flash with error counters and reporting "
        "of uncorrectable errors.",
        protects=("ecu",),
        detects=("bit_flip", "corruption"),
        indicative_dc="high",
        reference=_ANNEX_D + " (memory: error-detection-correction codes)",
    ),
    MechanismTemplate(
        "arction.program_flow_monitoring",
        "1.0.0",
        "Program flow monitoring",
        "program_flow",
        "Logical supervision of checkpoints and deadlines of safety-relevant tasks.",
        protects=("comp", "ecu"),
        detects=("omission", "commission", "timing"),
        indicative_dc="medium",
        reference=_ANNEX_D + " (processing units: program sequence monitoring)",
    ),
    MechanismTemplate(
        "arction.output_readback",
        "1.0.0",
        "Actuator output read-back",
        "output_readback",
        "Reads back the actuator command or feedback and compares it with the demanded "
        "value; inhibits the output on mismatch.",
        protects=("comp", "ecu"),
        detects=("stuck", "wrong_value", "open"),
        indicative_dc="medium",
        reference=_ANNEX_D + " (actuators: monitoring / test pattern)",
    ),
)

BUILTIN_TEMPLATES: Mapping[str, MechanismTemplate] = MappingProxyType(
    {t.template_id: t for t in _BUILTIN}
)


def list_builtin_templates() -> list[dict[str, Any]]:
    return [BUILTIN_TEMPLATES[k].to_dict() for k in sorted(BUILTIN_TEMPLATES)]


def get_builtin_template(template_id: str) -> MechanismTemplate:
    template = BUILTIN_TEMPLATES.get(template_id)
    if template is None:
        raise ValueError(f"Unknown built-in mechanism template '{template_id}'.")
    return template


# --------------------------------------------------------------------------------------
# Local template packs
# --------------------------------------------------------------------------------------


class TemplatePackError(ValueError):
    """Invalid local template pack (message lists every problem found)."""


class _PackTemplate(StrictModel):
    template_id: str
    version: str
    name: str = Field(min_length=1)
    mechanism_type: str = Field(min_length=1)
    description: str = ""
    protects: list[str] = Field(default_factory=list)
    detects: list[str] = Field(default_factory=list)
    indicative_dc: DcLevel = "medium"
    safe_state: str = ""
    reference: str = ""

    @field_validator("template_id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        if not _TEMPLATE_ID_RE.match(value):
            raise ValueError("template_id must be a dotted lower-case name, e.g. 'acme.watchdog'")
        if value.startswith(BUILTIN_CATALOG_ID.split(".")[0] + "."):
            raise ValueError("the 'arction.' namespace is reserved for built-in templates")
        return value

    @field_validator("version")
    @classmethod
    def _check_version(cls, value: str) -> str:
        if not _VERSION_RE.match(value):
            raise ValueError("version must look like '1.0' or '1.0.0'")
        return value


class _Pack(StrictModel):
    pack_id: str = Field(min_length=1)
    version: str
    description: str = ""
    templates: list[_PackTemplate] = Field(min_length=1, max_length=MAX_PACK_TEMPLATES)


@dataclass(frozen=True)
class TemplatePack:
    pack_id: str
    version: str
    description: str
    path: str
    templates: Mapping[str, MechanismTemplate]

    def to_dict(self) -> dict[str, Any]:
        return {
            "pack_id": self.pack_id,
            "version": self.version,
            "description": self.description,
            "path": self.path,
            "templates": [self.templates[k].to_dict() for k in sorted(self.templates)],
        }


def parse_template_pack(text: str, *, path: str = "<memory>") -> TemplatePack:
    """Validate pack content (YAML or JSON); raises :class:`TemplatePackError`."""
    try:
        raw = (
            json.loads(text) if path.lower().endswith(".json") else YAML(typ="safe").load(text)
        )
    except (json.JSONDecodeError, YAMLError) as exc:
        raise TemplatePackError(f"Template pack {path} is not valid YAML/JSON: {exc}") from exc
    if not isinstance(raw, dict):
        raise TemplatePackError(f"Template pack {path} must be a mapping with 'templates'.")
    try:
        pack = _Pack.model_validate(raw)
    except ValidationError as exc:
        problems = "; ".join(
            f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in exc.errors()
        )
        raise TemplatePackError(f"Invalid template pack {path}: {problems}") from exc
    ids = [t.template_id for t in pack.templates]
    dupes = sorted({i for i in ids if ids.count(i) > 1})
    if dupes:
        raise TemplatePackError(f"Invalid template pack {path}: duplicate template_id {dupes}")
    templates = {
        t.template_id: MechanismTemplate(
            template_id=t.template_id,
            version=t.version,
            name=t.name,
            mechanism_type=t.mechanism_type,
            description=t.description,
            protects=tuple(t.protects),
            detects=tuple(t.detects),
            indicative_dc=t.indicative_dc,
            safe_state=t.safe_state,
            reference=t.reference,
            source=f"pack:{pack.pack_id}@{pack.version}",
        )
        for t in pack.templates
    }
    return TemplatePack(
        pack.pack_id, pack.version, pack.description, path, MappingProxyType(templates)
    )


def load_template_pack(path: Path) -> TemplatePack:
    """Read and validate a local pack file; nothing is cached or persisted."""
    if not path.is_file():
        raise TemplatePackError(f"Template pack not found: {path}")
    if path.suffix.lower() not in {".yaml", ".yml", ".json"}:
        raise TemplatePackError("Template packs must be .yaml, .yml or .json files.")
    if path.stat().st_size > MAX_PACK_BYTES:
        raise TemplatePackError(f"Template pack exceeds {MAX_PACK_BYTES} bytes: {path}")
    return parse_template_pack(path.read_text(encoding="utf-8"), path=str(path))
