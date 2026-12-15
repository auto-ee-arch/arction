"""Validate artifacts against the existing release SHA-256 manifest format."""

import hashlib
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

ENTRY = re.compile(r"([0-9a-fA-F]{64})  (.+)")


def _path_parts(value: str) -> tuple[str, ...]:
    parts = PurePosixPath(value).parts
    reserved = any(PureWindowsPath(part).is_reserved() for part in parts)
    if (
        not parts
        or reserved
        or any(part in {"", ".", ".."} for part in value.split("/"))
        or any(part.endswith((" ", ".")) for part in parts)
        or any(char in value for char in '\\:<>"|?*')
        or any(ord(char) < 32 or ord(char) == 127 for char in value)
    ):
        raise ValueError("Unsafe artifact path.")
    return parts


def _below(root: Path, parts: tuple[str, ...]) -> Path:
    current = root
    for part in parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("Symbolic links are not allowed in release bundles.")
    if not current.resolve().is_relative_to(root):
        raise ValueError("Artifact path escapes release directory.")
    return current


def verify_variant(root: Path, name: str) -> dict[str, Any]:
    """Return a JSON-ready per-file report for a single variant."""
    files: list[dict[str, str]] = []
    result: dict[str, Any] = {"name": name, "status": "failed", "files": files}
    try:
        parts = _path_parts(name or "full")
        if len(parts) != 1:
            raise ValueError("Expected a single variant directory.")
        bundle = _below(root.resolve(strict=True), parts)
        manifest = _below(bundle, ("manifest.sha256",))
        if not manifest.is_file():
            raise ValueError("Release manifest is missing or is not a regular file.")
        entries = manifest.read_text(encoding="utf-8").splitlines()
        if not entries:
            raise ValueError("Release manifest is empty.")
    except (OSError, ValueError, RuntimeError) as exc:
        result["error"] = str(exc)
        return result

    seen: set[str] = set()
    parsed: list[tuple[dict[str, str], Path]] = []
    for line_no, line in enumerate(entries, start=1):
        match = ENTRY.fullmatch(line)
        if match is None:
            files.append({
                "path": f"manifest.sha256:{line_no}",
                "status": "invalid",
                "reason": "Expected a SHA-256 digest and a relative artifact path.",
            })
            continue
        digest, raw_path = match.groups()
        item = {"path": raw_path, "expected": digest.lower(), "status": "invalid"}
        files.append(item)
        try:
            parts = _path_parts(raw_path)
            key = raw_path.casefold()
            if key == "manifest.sha256" or key in seen:
                raise ValueError("Duplicate artifact or self-reference.")
            seen.add(key)
            parsed.append((item, _below(bundle, parts)))
        except (OSError, ValueError, RuntimeError) as exc:
            item["reason"] = str(exc)

    for item, artifact in parsed:
        try:
            if not artifact.exists():
                item["status"] = "missing"
            elif not artifact.is_file():
                item["reason"] = "Artifact is not a regular file."
            else:
                with artifact.open("rb") as stream:
                    actual = hashlib.file_digest(stream, "sha256").hexdigest()
                item["actual"] = actual
                item["status"] = "passed" if actual == item["expected"] else "mismatched"
        except OSError as exc:
            item["reason"] = str(exc)
    if all(item["status"] == "passed" for item in files):
        result["status"] = "passed"
    return result
