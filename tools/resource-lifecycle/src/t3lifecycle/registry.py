from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .model import Ownership, iso, utcnow


@dataclass(slots=True)
class Registry:
    path: Path
    resources: dict[str, Ownership] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    @classmethod
    def load(cls, path: Path) -> Registry:
        registry = cls(path=path)
        if not path.exists():
            return registry
        try:
            raw = json.loads(path.read_text())
        except (OSError, ValueError) as exc:
            registry.warnings.append(f"could not read ownership registry {path}: {exc}")
            return registry
        for key, value in (raw.get("resources") or {}).items():
            if isinstance(value, dict):
                ownership = Ownership.from_dict(value)
                # Everything persisted in this file is an adoption record and must
                # carry an identity fingerprint, even if the file was hand-edited.
                if ownership.source not in {"registry", "adoption"}:
                    ownership.source = "registry"
                registry.resources[key] = ownership
        return registry

    @staticmethod
    def key(kind: str, name: str) -> str:
        return f"{kind}:{name}"

    def get(self, kind: str, name: str) -> Ownership | None:
        return self.resources.get(self.key(kind, name))

    def put(self, kind: str, name: str, ownership: Ownership) -> None:
        self.resources[self.key(kind, name)] = ownership

    def remove(self, kind: str, name: str) -> bool:
        return self.resources.pop(self.key(kind, name), None) is not None

    def save(self) -> None:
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
