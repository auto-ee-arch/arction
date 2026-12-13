"""Behavioral & timing architecture models under functional/ (state machines, sequences, timing)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from arction.schema.common import (
    BaseEntity,
    CompId,
    FunctionalChainId,
    Identifier,
    InterfaceRef,
    PortRef,
    SequenceId,
    StateMachineId,
    StateRef,
    StrictModel,
    TimingId,
    VariantSpec,
)

PowerClass = Literal["SLEEP", "STANDBY", "ACTIVE"]
StateMachineKind = Literal["SYSTEM_POWER", "SYSTEM_MODE", "COMPONENT"]
SequenceMessageKind = Literal["async", "sync_call", "reply"]
TimingConstraintKind = Literal["E2E_LATENCY", "MODE_TRANSITION", "REACTION"]


class State(StrictModel):
    """Single state within a StateMachine."""

    name: Identifier
    power_class: PowerClass = "ACTIVE"
    active_chains: list[FunctionalChainId] = Field(default_factory=list)
    entry_actions: list[str] = Field(default_factory=list)
    description: str = ""


class Transition(StrictModel):
    """Directed state transition within a StateMachine."""

    from_state: Identifier = Field(alias="from")
    to_state: Identifier = Field(alias="to")
    trigger: InterfaceRef | None = None
    guard: str = ""
    max_duration_ms: float | None = Field(default=None, gt=0.0)
    variants: VariantSpec | None = None


class StateMachine(BaseEntity):
    """System power mode, system mode, or component-scoped state machine."""

    id: StateMachineId
    kind: StateMachineKind
    owner_ref: CompId | None = None
    initial_state: Identifier
    states: list[State] = Field(min_length=1)
    transitions: list[Transition] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_state_machine(self) -> StateMachine:
        if self.kind == "COMPONENT" and self.owner_ref is None:
            raise ValueError(
                f"StateMachine '{self.id}' with kind='COMPONENT' must specify 'owner_ref'"
            )
        if self.kind != "COMPONENT" and self.owner_ref is not None:
            raise ValueError(
                f"StateMachine '{self.id}' with kind='{self.kind}' cannot specify 'owner_ref'"
            )
        seen_names: set[str] = set()
        for st in self.states:
            if st.name in seen_names:
                raise ValueError(
                    f"StateMachine '{self.id}' declares duplicate state name '{st.name}'"
                )
            seen_names.add(st.name)
        return self


class SequenceMessage(StrictModel):
    """Ordered interaction message between two component ports in a Sequence."""

    from_port: PortRef = Field(alias="from")
    to_port: PortRef = Field(alias="to")
    interface: InterfaceRef
    kind: SequenceMessageKind = "async"
    label: str = ""
    variants: VariantSpec | None = None


class Sequence(BaseEntity):
    """Ordered behavioral interaction diagram scoped to a chain or system state."""

    id: SequenceId
    chain_ref: FunctionalChainId | None = None
    in_state: StateRef | None = None
    messages: list[SequenceMessage] = Field(min_length=1)


class TimingConstraint(BaseEntity):
    """Explicit end-to-end latency, reaction, or mode-transition timing requirement."""

    id: TimingId
    kind: TimingConstraintKind
    chain_ref: FunctionalChainId | None = None
    transition_from: StateRef | None = None
    transition_to: StateRef | None = None
    max_ms: float = Field(gt=0.0)
    max_jitter_ms: float | None = Field(default=None, ge=0.0)

    @model_validator(mode="after")
    def _validate_constraint_targets(self) -> TimingConstraint:
        if self.kind in {"E2E_LATENCY", "REACTION"}:
            if self.chain_ref is None:
                raise ValueError(
                    f"TimingConstraint '{self.id}' with kind='{self.kind}' must specify 'chain_ref'"
                )
            if self.transition_from is not None or self.transition_to is not None:
                raise ValueError(
                    f"TimingConstraint '{self.id}' with kind='{self.kind}' "
                    "cannot specify 'transition_from' or 'transition_to'"
                )
        elif self.kind == "MODE_TRANSITION":
            if self.transition_from is None or self.transition_to is None:
                raise ValueError(
                    f"TimingConstraint '{self.id}' with kind='MODE_TRANSITION' "
                    "must specify both 'transition_from' and 'transition_to'"
                )
            if self.chain_ref is not None:
                raise ValueError(
                    f"TimingConstraint '{self.id}' with kind='MODE_TRANSITION' "
                    "cannot specify 'chain_ref'"
                )
        return self
