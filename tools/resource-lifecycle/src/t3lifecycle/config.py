from __future__ import annotations

import math
import os
import tomllib
from dataclasses import dataclass, field, fields, is_dataclass
from pathlib import Path
from typing import Any


class ConfigError(ValueError):
    pass


def _expand(value: str) -> str:
    return os.path.expanduser(os.path.expandvars(value))


@dataclass(slots=True)
class PathsConfig:
    base_dir: str = "/opt/t3code"
    state_dir: str = ""  # defaults to <base_dir>/userdata/resource-lifecycle
    worktrees_dir: str = ""  # defaults to <base_dir>/worktrees
    scratch_dir: str = ""  # defaults to <base_dir>/scratch
    npm_cache: str = "~/.npm"
    uv_cache: str = "~/.cache/uv"
    pip_cache: str = "~/.cache/pip"
    playwright_cache: str = "~/.cache/ms-playwright"
    corepack_cache: str = "~/.cache/node/corepack"
    pnpm_store: str = "~/.local/share/pnpm/store"
    yarn_cache: str = "/usr/local/share/.cache/yarn"

    def resolve(self) -> PathsConfig:
        base = _expand(self.base_dir)
        return PathsConfig(
            base_dir=base,
            state_dir=_expand(self.state_dir) if self.state_dir else f"{base}/userdata/resource-lifecycle",
            worktrees_dir=_expand(self.worktrees_dir) if self.worktrees_dir else f"{base}/worktrees",
            scratch_dir=_expand(self.scratch_dir) if self.scratch_dir else f"{base}/scratch",
            npm_cache=_expand(self.npm_cache),
            uv_cache=_expand(self.uv_cache),
            pip_cache=_expand(self.pip_cache),
            playwright_cache=_expand(self.playwright_cache),
            corepack_cache=_expand(self.corepack_cache),
            pnpm_store=_expand(self.pnpm_store),
            yarn_cache=_expand(self.yarn_cache),
        )


@dataclass(slots=True)
class StorageConfig:
    warning_percent: int = 70
    routine_percent: int = 75
    aggressive_percent: int = 85
    critical_percent: int = 90
    auto_cleanup: bool = True
    min_free_gib: float = 2.0
    check_mount: str = "/"

    def validate(self) -> None:
        values = [
            self.warning_percent,
            self.routine_percent,
            self.aggressive_percent,
            self.critical_percent,
        ]
        if values != sorted(values) or len(set(values)) != 4:
            raise ConfigError("storage thresholds must be strictly increasing")
        if not 1 <= values[0] or values[-1] > 100:
            raise ConfigError("storage thresholds must be between 1 and 100")


@dataclass(slots=True)
class RetentionConfig:
    stopped_container_hours: int = 24
    network_hours: int = 24
    volume_days: int = 7
    data_volume_days: int = 14
    image_days: int = 14
    build_cache_hours: int = 72
    build_cache_keep_bytes: int = 512 * 1024 * 1024
    npm_days: int = 14
    uv_days: int = 14
    playwright_days: int = 30
    corepack_days: int = 30
    worktree_orphan_days: int = 7
    scratch_orphan_days: int = 7
    recent_protection_hours: int = 24

    def validate(self) -> None:
        for f in fields(self):
            value = getattr(self, f.name)
            if isinstance(value, bool) or not isinstance(value, int):
                raise ConfigError(f"{f.name} must be an integer")
            if f.name == "build_cache_keep_bytes":
                if value < 0:
                    raise ConfigError(f"{f.name} must be >= 0")
                continue
            if value < 0:
                raise ConfigError(f"{f.name} must be >= 0")
        if self.data_volume_days <= self.volume_days:
            raise ConfigError(
                "data_volume_days must be greater than volume_days; data volumes "
                "require the longer retention window"
            )


@dataclass(slots=True)
class SafetyConfig:
    dry_run: bool = True
    allow_data_volume_removal: bool = False  # legacy false accepted; true is unsupported
    allow_unowned: bool = False  # reserved: unowned resources are never deleted
    require_verified_adoption: bool = True
    worktree_mode: str = "report"  # report only; see validate()
    scratch_mode: str = "report"  # report only; see validate()
    protect_running_containers: bool = True
    stop_retired_running_containers: bool = False
    build_cache_prune: bool = False

    def validate(self) -> None:
        if self.allow_data_volume_removal:
            raise ConfigError("remove safety.allow_data_volume_removal; volumes are report-only")
        if self.worktree_mode != "report":
            raise ConfigError("safety.worktree_mode must be report; worktree removal is left to T3")
        if self.scratch_mode != "report":
            raise ConfigError(
                "safety.scratch_mode must be report; scratch removal cannot be "
                "coordinated with T3 path registration, so it stays report-only"
            )
        if self.allow_unowned:
            raise ConfigError(
                "safety.allow_unowned is not supported; unowned Docker resources are never deleted"
            )
        if not self.protect_running_containers:
            raise ConfigError(
                "safety.protect_running_containers cannot be disabled; running containers "
                "are always protected except for the stop_retired_running_containers opt-in"
            )


@dataclass(slots=True)
class CacheConfig:
    # Native cache cleanup is a separate opt-in from Docker cleanup.
    enabled: bool = False
    npm: bool = True
    uv: bool = True
    pip: bool = True
    playwright: bool = True
    corepack: bool = True
    pnpm: bool = True
    yarn: bool = True
    aggressive_npm_clean: bool = False
    aggressive_uv_clean: bool = False
    aggressive_corepack_clean: bool = False


@dataclass(slots=True)
class AlertsConfig:
    webhook_url: str = ""
    command: str = ""
    critical_cooldown_minutes: int = 60


@dataclass(slots=True)
class LabelsConfig:
    prefix: str = "io.t3code"
    owner: str = "t3code"

    def key(self, name: str) -> str:
        return f"{self.prefix}.{name}"


@dataclass(slots=True)
class Config:
    paths: PathsConfig = field(default_factory=PathsConfig)
    storage: StorageConfig = field(default_factory=StorageConfig)
    retention: RetentionConfig = field(default_factory=RetentionConfig)
    safety: SafetyConfig = field(default_factory=SafetyConfig)
    caches: CacheConfig = field(default_factory=CacheConfig)
    alerts: AlertsConfig = field(default_factory=AlertsConfig)
    labels: LabelsConfig = field(default_factory=LabelsConfig)

    def validate(self) -> None:
        self.storage.validate()
        self.retention.validate()
        self.safety.validate()
        if not self.paths.base_dir:
            raise ConfigError("paths.base_dir must not be empty")

    @property
    def state_path(self) -> Path:
        return Path(self.paths.state_dir)

    @property
    def registry_path(self) -> Path:
        return self.state_path / "registry.json"


def _type_error(where: str, key: str, expected: str) -> ConfigError:
    return ConfigError(f"{where}.{key} must be {expected}")


def _merge_dataclass(instance: Any, values: dict[str, Any], where: str) -> None:
    allowed = {f.name for f in fields(instance)}
    for key, value in values.items():
        if key not in allowed:
            raise ConfigError(f"unknown config key: {where}.{key}")
        current = getattr(instance, key)
        if is_dataclass(current):
            if not isinstance(value, dict):
                raise _type_error(where, key, "a table")
            _merge_dataclass(current, value, f"{where}.{key}")
            continue
        # TOML decodes booleans as bool, which is also an int subclass. Validate
        # against the declared default so "false" and nan cannot enable switches.
        if isinstance(current, bool):
            if not isinstance(value, bool):
                raise _type_error(where, key, "a boolean")
        elif isinstance(current, int):
            if isinstance(value, bool) or not isinstance(value, int):
                raise _type_error(where, key, "an integer")
        elif isinstance(current, float):
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise _type_error(where, key, "a finite number")
            if not math.isfinite(float(value)):
                raise _type_error(where, key, "a finite number")
        elif isinstance(current, str):
            if not isinstance(value, str):
                raise _type_error(where, key, "a string")
        setattr(instance, key, value)


def load_config(path: str | os.PathLike[str] | None = None) -> Config:
    cfg = Config()
    if path is not None:
        p = Path(path).expanduser()
        if not p.exists():
            raise ConfigError(f"config file not found: {p}")
        with p.open("rb") as fh:
            raw = tomllib.load(fh)
        for section, values in raw.items():
            if section not in {"paths", "storage", "retention", "safety", "caches", "alerts", "labels"}:
                raise ConfigError(f"unknown config section: {section}")
            if not isinstance(values, dict):
                raise ConfigError(f"config section {section} must be a table")
            _merge_dataclass(getattr(cfg, section), values, section)
    cfg.paths = cfg.paths.resolve()
    cfg.validate()
    return cfg
