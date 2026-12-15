"""Conservative three-way merging of immutable project source snapshots."""

from difflib import SequenceMatcher

from arction.editor.persistence import Sources, differences

Edit = tuple[int, int, list[str]]


def _edits(base: list[str], other: list[str]) -> list[Edit]:
    return [
        (start, end, other[first:last])
        for kind, start, end, first, last in SequenceMatcher(
            None, base, other, autojunk=False
        ).get_opcodes()
        if kind != "equal"
    ]


def _overlap(a: Edit, b: Edit) -> bool:
    i, j, _ = a
    k, m, _ = b
    if i == j:
        return k <= i <= m
    if k == m:
        return i <= k <= j
    return max(i, k) < min(j, m)


def _merge_file(base: str, local: str, disk: str) -> str | None:
    lines = base.splitlines(keepends=True)
    left = _edits(lines, local.splitlines(keepends=True))
    right = _edits(lines, disk.splitlines(keepends=True))
    if any(a != b and _overlap(a, b) for a in left for b in right):
        return None
    edits = left + [edit for edit in right if edit not in left]
    for start, end, replacement in sorted(edits, key=lambda e: e[:2], reverse=True):
        lines[start:end] = replacement
    return "".join(lines)


def merge_sources(base: Sources, local: Sources, disk: Sources) -> tuple[Sources, list[str]]:
    merged = dict(disk)
    conflicts = []
    for path in differences(base, local):
        original, studio, external = base.get(path), local.get(path), disk.get(path)
        if external == studio:
            continue
        if original == external:
            if studio is None:
                merged.pop(path, None)
            else:
                merged[path] = studio
        elif original is not None and studio is not None and external is not None:
            result = _merge_file(original, studio, external)
            if result is None:
                conflicts.append(path)
            else:
                merged[path] = result
        else:
            conflicts.append(path)
    return merged, conflicts
