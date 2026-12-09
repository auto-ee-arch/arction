"""Functional & logical architecture layer schema (functional/)."""

from __future__ import annotations

from pydantic import Field

from arction.schema.common import (
    BaseEntity,
    CompId,
    FunctionalChainId,
    Identifier,
    InterfaceRef,
    PortRef,
    ReqId,
    StrictModel,
    VariantSpec,
)


class Port(StrictModel):
    """Typed input or output port on a LogicalComponent."""

    name: Identifier
    interface_ref: InterfaceRef
    variants: VariantSpec | None = None
    description: str = ""


class LogicalComponent(BaseEntity):
    """Hardware-agnostic software/function block (SysML v2 part def)."""

    id: CompId
    inputs: list[Port] = Field(default_factory=list)
    outputs: list[Port] = Field(default_factory=list)
    period_ms: float | None = Field(default=None, gt=0.0)


class FunctionalChainStep(StrictModel):
    """Directed causal link between two component ports inside a FunctionalChain."""

    from_port: PortRef = Field(alias="from")
    to_port: PortRef = Field(alias="to")
    interface: InterfaceRef
    variants: VariantSpec | None = None


class FunctionalChain(BaseEntity):
    """End-to-end causal chain (Sensor -> Compute -> Actuator) with latency budget."""

    id: FunctionalChainId
    e2e_latency_budget_ms: float = Field(gt=0.0)
    safety_goal_ref: ReqId | None = None
    active_in_standby: bool = False
    steps: list[FunctionalChainStep] = Field(min_length=1)


class FunctionalFile(StrictModel):
    """Allowed top-level structure for YAML files under functional/."""

    logical_components: list[LogicalComponent] = Field(default_factory=list)
    functional_chains: list[FunctionalChain] = Field(default_factory=list)
