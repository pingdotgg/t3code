from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .config import Config
from .model import StorageSnapshot


@dataclass(slots=True)
class ThresholdDecision:
    level: str  # none | warning | routine | aggressive | critical
    used_percent: float
    reason: str
    should_cleanup: bool
    aggressive: bool
    critical: bool


def snapshot(config: Config) -> StorageSnapshot:
    mount = config.storage.check_mount
    if not Path(mount).exists():
        mount = "/"
    return StorageSnapshot.from_statvfs(mount)


def evaluate(config: Config, current: StorageSnapshot) -> ThresholdDecision:
    pct = current.used_percent
    s = config.storage
    if pct >= s.critical_percent:
        level = "critical"
    elif pct >= s.aggressive_percent:
        level = "aggressive"
    elif pct >= s.routine_percent:
        level = "routine"
    elif pct >= s.warning_percent:
        level = "warning"
    else:
        level = "none"

    low_free = current.available_bytes < s.min_free_gib * 1024**3
    if low_free and level in {"none", "warning"}:
        level = "routine"

    reason_map = {
        "none": f"filesystem at {pct:.1f}%; below warning threshold {s.warning_percent}%",
        "warning": f"filesystem at {pct:.1f}%; warning threshold {s.warning_percent}% reached",
        "routine": f"filesystem at {pct:.1f}%; routine cleanup threshold {s.routine_percent}% reached",
        "aggressive": f"filesystem at {pct:.1f}%; aggressive cleanup threshold {s.aggressive_percent}% reached",
        "critical": f"filesystem at {pct:.1f}%; critical threshold {s.critical_percent}% reached",
    }
    reason = reason_map[level]
    if low_free:
        reason += f" (free space {current.available_bytes / 1024**3:.1f} GiB below minimum {s.min_free_gib} GiB)"
    return ThresholdDecision(
        level=level,
        used_percent=pct,
        reason=reason,
        should_cleanup=level in {"routine", "aggressive", "critical"},
        aggressive=level in {"aggressive", "critical"},
        critical=level == "critical",
    )
