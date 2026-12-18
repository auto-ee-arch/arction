"""Shared read-only payload for the 0.7 safety evidence views (Studio and Web Explorer).

``export_safety_quant_payload`` bundles DFA, FMEDA, fault scenarios and FMEA closure into a
JSON-serializable, deterministic and scale-guarded dictionary (long lists are capped, totals
are always reported) for graph.json and the Studio safety tabs.

Shape (``format = "arction.safety_quant/1"``)::

    {
      "format", "reference_date",
      "dfa": {"categories", "status_counts", "single_points_evaluated", "note",
              "group_count", "groups": [DfaGroup...], "groups_truncated",
              "chain_count", "chains": [DfaChain...], "chains_truncated"},
      "fmeda": {"formula_version", "units", "formulas", "pmhf_method", "note", "gap_count",
                "entry_count", "entries": [...], "entries_truncated", "goals": [...],
                "overall": {...}},
      "fault_scenarios": {"event_vocabulary", "scenario_count", "scenarios": [...],
                          "scenarios_truncated", "run_count", "orphan_runs": [...]},
      "fmea_closure": {"status_counts", "reopened_count", "unrated_count", "action_count",
                       "item_count", "items_scope", "items": [...], "items_truncated",
                       "chain_actions": {chain_id: [...]}, "chain_actions_truncated"}
    }

Within DFA groups/chains, entity lists longer than ``MAX_REFS`` are cut and accompanied by a
``*_total`` count.
"""

from __future__ import annotations

from datetime import date
from typing import TYPE_CHECKING, Any

from arction.analysis.dfa import analyze_dfa
from arction.analysis.fault_scenarios import analyze_fault_scenarios
from arction.analysis.fmea_closure import analyze_fmea_closure, resolve_today
from arction.analysis.fmeda import analyze_fmeda
from arction.schema.project import schema_at_least

if TYPE_CHECKING:
    from arction.analysis.safety import SafetyAnalysisReport
    from arction.core.graph import ArchitectureGraph

PAYLOAD_FORMAT = "arction.safety_quant/1"
MAX_GROUPS = 300
MAX_CHAINS = 300
MAX_REFS = 50
MAX_FMEDA_ENTRIES = 500
MAX_SCENARIOS = 300
MAX_RUNS_PER_SCENARIO = 50
MAX_CLOSURE_ITEMS = 1000
MAX_CHAIN_ACTIONS = 200


def graph_safety_quant_payload(
    graph: ArchitectureGraph, safety_report: SafetyAnalysisReport
) -> dict[str, Any]:
    """Keep graph.json envelope fields separate from the existing RPC report."""
    enabled = schema_at_least(graph.config.schema_version, "1.4")
    payload: dict[str, Any] = {
        "schema": PAYLOAD_FORMAT, "format": PAYLOAD_FORMAT, "enabled": enabled
    }
    if enabled:
        payload.update(export_safety_quant_payload(graph, safety_report, authored_items_only=True))
    return payload


def _cap_list(obj: dict[str, Any], key: str, limit: int) -> None:
    value = obj.get(key)
    if isinstance(value, list) and len(value) > limit:
        obj[f"{key}_total"] = len(value)
        obj[key] = value[:limit]


def _cap_refs(node: Any) -> Any:
    """Recursively cap string-id lists (entity references) inside a DFA dump."""
    if isinstance(node, dict):
        for key in list(node):
            val = node[key]
            if isinstance(val, list) and val and all(isinstance(x, str) for x in val):
                _cap_list(node, key, MAX_REFS)
            elif isinstance(val, list) and val and all(isinstance(x, list) for x in val):
                node[key] = [v[:MAX_REFS] for v in val]
            else:
                _cap_refs(val)
    elif isinstance(node, list):
        for item in node:
            _cap_refs(item)
    return node


def export_safety_quant_payload(
    graph: ArchitectureGraph,
    safety_report: SafetyAnalysisReport,
    *,
    today: date | str | None = None,
    authored_items_only: bool = False,
) -> dict[str, Any]:
    """Build the deterministic DFA/FMEDA/fault-scenario/FMEA-closure payload.

    With ``authored_items_only`` (used by graph.json) ``fmea_closure.items`` lists only
    failure modes with authored closure state (ratings, rationale, residual risk, actions,
    history or a review status); counts stay exact and ``items_scope`` says which list was
    emitted. Studio fetches the full backlog through ``fmea.closure``.
    """
    ref_date = resolve_today(today)
    dfa = analyze_dfa(graph, safety_report, today=ref_date)
    fmeda = analyze_fmeda(graph)
    scenarios = analyze_fault_scenarios(graph)
    closure = analyze_fmea_closure(graph, safety_report, today=ref_date)

    groups = [_cap_refs(g.model_dump(mode="json")) for g in dfa.groups]
    chains = [_cap_refs(c.model_dump(mode="json")) for c in dfa.chains]
    dfa_payload: dict[str, Any] = {
        "categories": list(dfa.categories),
        "status_counts": dfa.status_counts,
        "single_points_evaluated": dfa.single_points_evaluated,
        "note": dfa.note,
        "group_count": len(groups),
        "groups": groups[:MAX_GROUPS],
        "groups_truncated": len(groups) > MAX_GROUPS,
        "chain_count": len(chains),
        "chains": chains[:MAX_CHAINS],
        "chains_truncated": len(chains) > MAX_CHAINS,
    }

    fmeda_dump = fmeda.model_dump(mode="json")
    entries = fmeda_dump.pop("entries")
    fmeda_payload: dict[str, Any] = {
        **fmeda_dump,
        "entry_count": len(entries),
        "entries": entries[:MAX_FMEDA_ENTRIES],
        "entries_truncated": len(entries) > MAX_FMEDA_ENTRIES,
    }

    sc_items: list[dict[str, Any]] = []
    run_count = 0
    for sc in scenarios.scenarios:
        item = sc.model_dump(mode="json")
        run_count += len(item["runs"])
        _cap_list(item, "runs", MAX_RUNS_PER_SCENARIO)
        sc_items.append(item)
    scenario_payload: dict[str, Any] = {
        "event_vocabulary": list(scenarios.event_vocabulary),
        "scenario_count": len(sc_items),
        "scenarios": sc_items[:MAX_SCENARIOS],
        "scenarios_truncated": len(sc_items) > MAX_SCENARIOS,
        "run_count": run_count + len(scenarios.orphan_runs),
        "orphan_runs": [r.model_dump(mode="json") for r in scenarios.orphan_runs][
            :MAX_RUNS_PER_SCENARIO
        ],
    }

    # The source overlays are the authority, including explicitly unscored drafts.
    # Avoid serializing generated, unauthored rows a second time in graph.json.
    items = [
        item for item in closure.items
        if not authored_items_only or item.failure_mode_id in graph.fmea_ratings
    ]
    chain_actions: dict[str, Any] = {}
    truncated_chains = False
    for cid, refs in closure.chain_actions.items():
        dumped = [r.model_dump(mode="json") for r in refs]
        if len(dumped) > MAX_CHAIN_ACTIONS:
            truncated_chains = True
        chain_actions[cid] = dumped[:MAX_CHAIN_ACTIONS]
    closure_payload: dict[str, Any] = {
        "status_counts": closure.status_counts,
        "reopened_count": closure.reopened_count,
        "unrated_count": closure.unrated_count,
        "action_count": closure.action_count,
        "item_count": len(closure.items),
        "listed_item_count": len(items),
        "items_scope": "authored" if authored_items_only else "all",
        "items": [i.model_dump(mode="json") for i in items[:MAX_CLOSURE_ITEMS]],
        "items_truncated": len(items) > MAX_CLOSURE_ITEMS,
        "chain_actions": chain_actions,
        "chain_actions_truncated": truncated_chains,
    }
    return {
        "format": PAYLOAD_FORMAT,
        "reference_date": ref_date.isoformat(),
        "dfa": dfa_payload,
        "fmeda": fmeda_payload,
        "fault_scenarios": scenario_payload,
        "fmea_closure": closure_payload,
    }
