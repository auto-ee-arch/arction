"""UTF-8 source snapshots and recoverable, optimistic multi-document writes."""

import hashlib
import json
import os
import tempfile
from collections.abc import Callable
from pathlib import Path, PureWindowsPath

from arction.core.loader import LAYER_SPECS

LAYERS = {spec.directory for spec in LAYER_SPECS}
Sources = dict[str, str]


def target(root: Path, name: str) -> Path:
    parts = name.split("/")
    if name != "arction.yaml" and (
        len(parts) < 2 or parts[0] not in LAYERS or not name.endswith((".yaml", ".yml"))
    ):
        raise ValueError(f"Invalid source path: {name}")
    base = root.resolve()
    path = base
    for part in parts:
        if (
            not part
            or part.startswith(".")
            or part.endswith((" ", "."))
            or any(c in part for c in '\\:*?"<>|')
            or PureWindowsPath(part).is_reserved()
        ):
            raise ValueError(f"Invalid source path: {name}")
        path /= part
        if path.is_symlink() or path.resolve() != path:
            raise ValueError(f"Linked sources are not supported: {name}")
    return path


def read_sources(root: Path) -> Sources:
    base = root.resolve()
    names = ["arction.yaml"]
    for layer in sorted(LAYERS):
        folder = base / layer
        if folder.is_symlink() or folder.resolve() != folder:
            raise ValueError(f"Linked layers are not supported: {layer}")
        if not folder.exists():
            continue
        for path in sorted(folder.rglob("*")):
            if (
                path.suffix in {".yaml", ".yml"}
                and path.is_file()
                and not any(p.startswith(".") for p in path.relative_to(folder).parts)
            ):
                names.append(path.relative_to(base).as_posix())
    return {key: target(base, key).read_bytes().decode("utf-8") for key in names}


def _replace(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            stream.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        if path.exists():
            tmp.chmod(path.stat().st_mode)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def differences(base: Sources, docs: Sources) -> list[str]:
    return [k for k in sorted(base.keys() | docs.keys()) if base.get(k) != docs.get(k)]


class Store:
    def __init__(self, root: Path) -> None:
        self.root = root
        home = Path(os.environ.get("LOCALAPPDATA", Path.home()))
        key = hashlib.sha256(os.fsencode(os.path.normcase(root))).hexdigest()
        self.journal = home / "ArctionStudio" / "recovery" / (key + ".json")
        self.snapshot = self.journal.with_suffix(".draft")

    def autosave(self, base: Sources, current: Sources) -> None:
        if current == base:
            self.snapshot.unlink(missing_ok=True)
            return
        _replace(self.snapshot, json.dumps({"base": base, "sources": current}))

    def pending(self, base: Sources) -> tuple[str | None, Sources | None]:
        if not self.snapshot.exists():
            return None, None
        try:
            data = json.loads(self.snapshot.read_text(encoding="utf-8"))
            sources = data["sources"]
            if not isinstance(sources, dict) or "arction.yaml" not in sources:
                raise ValueError("Invalid snapshot")
            for name, text in sources.items():
                target(self.root, name)
                if not isinstance(text, str):
                    raise ValueError("Invalid document")
            if sources == base:
                # The last commit completed before its draft could be removed.
                self.snapshot.unlink()
                return None, None
            if data["base"] == base:
                return "available", sources
        except (KeyError, TypeError, ValueError):
            pass
        return "conflict", None

    def recover(self) -> None:
        if not self.journal.exists():
            return
        changes = json.loads(self.journal.read_text("utf-8"))
        conflicts: list[str] = []
        remaining: dict[str, list[str | None]] = {}
        for name, (before, after) in changes.items():
            path = target(self.root, name)
            current = path.read_bytes().decode("utf-8") if path.exists() else None
            if current == before:
                continue
            if current != after:
                conflicts.append(name)
                remaining[name] = [before, after]
                continue
            if before is None:
                path.unlink()
            else:
                _replace(path, before)
        if conflicts:
            _replace(self.journal, json.dumps(remaining))
            joined = ", ".join(conflicts)
            raise ValueError(f"Recovery conflict in {joined}. Backup: {self.journal}")
        self.journal.unlink()

    def commit(self, base: Sources, docs: Sources, verify: Callable[[Sources], object]) -> None:
        changes = {k: (base.get(k), docs.get(k)) for k in differences(base, docs)}
        if read_sources(self.root) != base:
            raise ValueError(
                "Files changed outside Studio. Review the diff and reopen the project."
            )
        if not changes:
            return
        if self.journal.exists():
            raise ValueError("Recovery required. Reopen this project.")
        _replace(self.journal, json.dumps(changes))
        written: list[str] = []
        try:
            for name, (before, after) in changes.items():
                path = target(self.root, name)
                if (path.read_bytes().decode("utf-8") if path.exists() else None) != before:
                    raise ValueError(f"Concurrent modification: {name}")
                if after is None:
                    path.unlink()
                else:
                    _replace(path, after)
                written.append(name)
            saved = read_sources(self.root)
            if docs != saved:
                raise ValueError("Saved files differ from the validated snapshot.")
            verify(saved)
            self.journal.unlink()
        except BaseException:
            # Restrict rollback to files written during this commit so an untouched
            # concurrently modified file never aborts reverting earlier writes.
            rollback_changes = {name: changes[name] for name in written}
            if rollback_changes:
                try:
                    _replace(self.journal, json.dumps(rollback_changes))
                    self.recover()
                except OSError:
                    # Under ENOSPC or read-only journal failures, still roll back written files
                    # directly using the in-memory original contents before re-raising.
                    for name, (before, _after) in rollback_changes.items():
                        path = target(self.root, name)
                        if before is None:
                            path.unlink(missing_ok=True)
                        else:
                            try:
                                _replace(path, before)
                            except OSError:
                                path.write_bytes(before.encode("utf-8"))
                    self.journal.unlink(missing_ok=True)
            else:
                self.journal.unlink(missing_ok=True)
            raise
