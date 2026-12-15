"""Shared deterministic helpers reused across Arction exporters (DRY / SSOT)."""

from __future__ import annotations

from arction.schema.interfaces import ServiceDatatype


def topo_sort_datatypes(datatypes: list[ServiceDatatype]) -> list[ServiceDatatype]:
    """Topologically sort ServiceDatatype declarations so referenced types appear first."""
    by_name: dict[str, ServiceDatatype] = {dt.name: dt for dt in datatypes}
    deps: dict[str, set[str]] = {}
    for dt in datatypes:
        dt_deps: set[str] = set()
        if dt.kind == "struct":
            for fld in dt.fields:
                if fld.type in by_name and fld.type != dt.name:
                    dt_deps.add(fld.type)
        elif dt.kind == "array" and dt.element_type in by_name and dt.element_type != dt.name:
            dt_deps.add(dt.element_type)
        deps[dt.name] = dt_deps

    ordered: list[ServiceDatatype] = []
    remaining = set(by_name.keys())
    while remaining:
        ready = sorted(name for name in remaining if not (deps[name] & remaining))
        if not ready:
            # Break any cycle deterministically by name
            ready = [min(remaining)]
        for name in ready:
            ordered.append(by_name[name])
            remaining.remove(name)
    return ordered
