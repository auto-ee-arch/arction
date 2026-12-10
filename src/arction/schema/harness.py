"""Physical wire harness schema under topology/ (explicit wires, splices, inline connectors)."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import Field, model_validator

from arction.schema.common import (
    BaseEntity,
    BusId,
    ConnId,
    EcuId,
    HarnessId,
    InlineConnId,
    PowerId,
    SpliceId,
    StrictModel,
    VariantSpec,
    WireId,
)


class EcuPinEndpoint(StrictModel):
    """Wire termination on an ECU connector pin."""

    kind: Literal["ecu_pin"] = "ecu_pin"
    ecu_ref: EcuId
    connector_id: ConnId
    pin: str = Field(min_length=1)


class SpliceEndpoint(StrictModel):
    """Wire termination at a harness splice node."""

    kind: Literal["splice"] = "splice"
    splice_ref: SpliceId


class InlineEndpoint(StrictModel):
    """Wire termination at an inline bulkhead/zone connector cavity."""

    kind: Literal["inline"] = "inline"
    inline_ref: InlineConnId
    cavity: str = Field(min_length=1)


class FuseEndpoint(StrictModel):
    """Wire termination at a PDC/zonal FuseChannel output terminal."""

    kind: Literal["fuse"] = "fuse"
    fuse_ref: PowerId


Endpoint = Annotated[
    EcuPinEndpoint | SpliceEndpoint | InlineEndpoint | FuseEndpoint,
    Field(discriminator="kind"),
]


class Splice(StrictModel):
    """Multi-wire electrical splice within a Harness."""

    id: SpliceId
    name: str = Field(min_length=1)
    description: str = ""


class InlineConnector(StrictModel):
    """Intermediate inline connector joining harness segments."""

    id: InlineConnId
    name: str = Field(min_length=1)
    cavities: list[str] = Field(min_length=1)
    description: str = ""

    @model_validator(mode="after")
    def _validate_unique_cavities(self) -> InlineConnector:
        if len(set(self.cavities)) != len(self.cavities):
            raise ValueError(f"InlineConnector '{self.id}' declares duplicate cavity IDs")
        return self


class Wire(StrictModel):
    """Explicit physical wire segment overriding or extending derived harness wires."""

    id: WireId
    from_end: Endpoint = Field(alias="from")
    to_end: Endpoint = Field(alias="to")
    bus_ref: BusId | None = None
    fuse_ref: PowerId | None = None
    signal_name: str = ""
    cross_section_mm2: float = Field(gt=0.0)
    color: str | None = Field(default=None, min_length=1)
    length_mm: float | None = Field(default=None, gt=0.0)
    twisted_with: WireId | None = None
    variants: VariantSpec = Field(default_factory=lambda: ["all"])

    @model_validator(mode="after")
    def _validate_wire(self) -> Wire:
        if self.from_end == self.to_end:
            raise ValueError(f"Wire '{self.id}' cannot connect an endpoint to itself")
        if self.twisted_with == self.id:
            raise ValueError(f"Wire '{self.id}' cannot set twisted_with to itself")
        if self.bus_ref is not None and self.fuse_ref is not None:
            raise ValueError(f"Wire '{self.id}' cannot specify both 'bus_ref' and 'fuse_ref'")
        return self


class Harness(BaseEntity):
    """Physical wiring harness assembly grouping splices, inline connectors, and wires."""

    id: HarnessId
    splices: list[Splice] = Field(default_factory=list)
    inline_connectors: list[InlineConnector] = Field(default_factory=list)
    wires: list[Wire] = Field(default_factory=list)
