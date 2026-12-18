"""Functional & logical architecture layer schema (functional/)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from arction.schema.architecture_resources import ChannelType
from arction.schema.behavior import Sequence, StateMachine, TimingConstraint
from arction.schema.common import (
    BaseEntity,
    CompId,
    FunctionalChainId,
    FunctionId,
    Identifier,
    InterfaceRef,
    PortRef,
    SafetyGoalRef,
    StrictModel,
    VariantSpec,
)


class Function(BaseEntity):
    """Logical capability that can be decomposed before selecting components."""

    id: FunctionId
    parent_ref: FunctionId | None = None
    component_refs: list[CompId] = Field(default_factory=list)


class Port(StrictModel):
    """Typed input or output port on a LogicalComponent."""

    name: Identifier
    interface_ref: InterfaceRef
    hardware_io: ChannelType | None = None
    variants: VariantSpec | None = None
    description: str = ""


class LogicalComponent(BaseEntity):
    """Hardware-agnostic software/function block (SysML v2 part def)."""

    id: CompId
    inputs: list[Port] = Field(default_factory=list)
    outputs: list[Port] = Field(default_factory=list)
    period_ms: float | None = Field(default=None, gt=0.0)
    wcet_ms: float | None = Field(default=None, gt=0.0)
    bcet_ms: float | None = Field(default=None, ge=0.0)

    @model_validator(mode="after")
    def _validate_timing_bounds(self) -> LogicalComponent:
        if (
            self.wcet_ms is not None
            and self.period_ms is not None
            and self.wcet_ms > self.period_ms
        ):
            raise ValueError(
                f"LogicalComponent '{self.id}' wcet_ms ({self.wcet_ms}) "
                f"cannot exceed period_ms ({self.period_ms})"
            )
        if self.bcet_ms is not None:
            if self.wcet_ms is None:
                raise ValueError(
                    f"LogicalComponent '{self.id}' cannot specify bcet_ms without wcet_ms"
                )
            if self.bcet_ms > self.wcet_ms:
                raise ValueError(
                    f"LogicalComponent '{self.id}' bcet_ms ({self.bcet_ms}) "
                    f"cannot exceed wcet_ms ({self.wcet_ms})"
                )
        return self


class FunctionalChainStep(StrictModel):
    """Directed causal link between two component ports inside a FunctionalChain."""

    from_port: PortRef = Field(alias="from")
    to_port: PortRef = Field(alias="to")
    interface: InterfaceRef
    redundancy_group: Identifier | None = None
    variants: VariantSpec | None = None
    budget_share_ms: float | None = Field(default=None, gt=0.0)
    wcet_source: Literal["model_default", "estimated", "measured"] | None = None


class FunctionalChain(BaseEntity):
    """End-to-end causal chain (Sensor -> Compute -> Actuator) with latency budget."""

    id: FunctionalChainId
    e2e_latency_budget_ms: float = Field(gt=0.0)
    safety_goal_ref: SafetyGoalRef | None = None
    active_in_standby: bool = False
    steps: list[FunctionalChainStep] = Field(min_length=1)


class FunctionalFile(StrictModel):
    """Allowed top-level structure for YAML files under functional/."""

    functions: list[Function] = Field(default_factory=list)
    logical_components: list[LogicalComponent] = Field(default_factory=list)
    functional_chains: list[FunctionalChain] = Field(default_factory=list)
    state_machines: list[StateMachine] = Field(default_factory=list)
    sequences: list[Sequence] = Field(default_factory=list)
    timing_constraints: list[TimingConstraint] = Field(default_factory=list)
