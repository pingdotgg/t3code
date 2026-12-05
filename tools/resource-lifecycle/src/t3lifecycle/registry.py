from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .model import Ownership, iso, utcnow


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


class RegistryError(RuntimeError):
    """An existing registry could not be trusted; writes are refused."""


@dataclass(slots=True)
class Registry:
    path: Path
    resources: dict[str, Ownership] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    # Distinguished from a missing file: a failed read must never be replaced.
    load_failed: bool = False

    @classmethod
    def load(cls, path: Path) -> Registry:
        registry = cls(path=path)
        # Read inside the handler: `Path.exists()` can itself raise on a parent
        # that the service cannot traverse, aborting the audit instead of
        # recording a failed registry load.
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return registry
        except (OSError, UnicodeDecodeError) as exc:
            return registry._invalid(f"could not read ownership registry {path}: {exc}")
        try:
            raw = json.loads(text, object_pairs_hook=_unique_json_object)
        except ValueError as exc:
            return registry._invalid(f"could not read ownership registry {path}: {exc}")
        if not isinstance(raw, dict):
            return registry._invalid(
                f"ownership registry {path} must contain a JSON object, not "
                f"{type(raw).__name__}"
            )
        schema = raw.get("schema", 1)
        if type(schema) is not int or schema != 1:
            return registry._invalid(
                f"ownership registry {path} has an unsupported schema (expected integer 1)"
            )
        if "resources" not in raw:
            # A misspelled key must not read as an empty registry: labels would
            # then replace adoption records that exist but were not loaded.
            return registry._invalid(
                f"ownership registry {path} is missing the 'resources' object"
            )
        resources = raw["resources"]
        if not isinstance(resources, dict):
            return registry._invalid(
                f"ownership registry {path} 'resources' must be a JSON object"
            )
        parsed: dict[str, Ownership] = {}
        for key, value in resources.items():
            if not isinstance(key, str) or not key:
                return registry._invalid(
                    f"ownership registry {path} has an invalid resource key"
                )
            if not isinstance(value, dict):
                return registry._invalid(
                    f"ownership registry {path} entry {key!r} must be a JSON object"
                )
            try:
                ownership = Ownership.from_dict(value)
            except ValueError as exc:
                return registry._invalid(
                    f"ownership registry {path} entry {key!r} is invalid: {exc}"
                )
            # Everything persisted in this file is an adoption record and must
            # carry an identity fingerprint, even if the file was hand-edited.
            if ownership.source not in {"registry", "adoption"}:
                ownership.source = "registry"
            parsed[key] = ownership
        registry.resources = parsed
        return registry

    def _invalid(self, warning: str) -> Registry:
        # A malformed registry cannot distinguish "no record" from "corrupt
        # record", so it must not authorise label fallback or be overwritten.
        self.resources = {}
        self.load_failed = True
        self.warnings.append(warning + "; Docker cleanup is disabled until it is repaired")
        return self

    @staticmethod
    def key(kind: str, name: str) -> str:
        return f"{kind}:{name}"

    def get(self, kind: str, name: str) -> Ownership | None:
        if self.load_failed:
            return None
        return self.resources.get(self.key(kind, name))

    def put(self, kind: str, name: str, ownership: Ownership) -> None:
        if self.load_failed:
            raise RegistryError(
                "ownership registry could not be loaded; refusing to overwrite it"
            )
        self.resources[self.key(kind, name)] = ownership

    def remove(self, kind: str, name: str) -> bool:
        if self.load_failed:
            raise RegistryError(
                "ownership registry could not be loaded; refusing to overwrite it"
            )
        return self.resources.pop(self.key(kind, name), None) is not None

    def save(self) -> None:
        if self.load_failed:
            raise RegistryError(
                "ownership registry could not be loaded; refusing to overwrite it"
            )
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "schema": 1,
            "updatedAt": iso(utcnow()),
            "resources": {key: value.to_dict() for key, value in sorted(self.resources.items())},
        }
        fd, tmp = tempfile.mkstemp(prefix=".registry-", suffix=".json", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump(payload, handle, indent=2)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        finally:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": 1,
            "updatedAt": iso(utcnow()),
            "resources": {key: value.to_dict() for key, value in sorted(self.resources.items())},
        }
