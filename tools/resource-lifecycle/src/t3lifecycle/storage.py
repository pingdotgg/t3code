from __future__ import annotations

import os
from dataclasses import dataclass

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
    if not mount:
        return StorageSnapshot(
            mount="(empty)",
            total_bytes=0,
            used_bytes=0,
            available_bytes=0,
            used_percent=0.0,
            available=False,
            error="configured storage.check_mount is empty",
        )
    # A directory that is not itself a mount point resolves to its parent
    # filesystem, whose pressure must not authorise cleanup here.
    try:
        is_mount = os.path.ismount(mount)
    except OSError as exc:
        return StorageSnapshot(
            mount=mount,
            total_bytes=0,
            used_bytes=0,
            available_bytes=0,
            used_percent=0.0,
            available=False,
            error=str(exc),
        )
    if not is_mount:
        return StorageSnapshot(
            mount=mount,
            total_bytes=0,
            used_bytes=0,
            available_bytes=0,
            used_percent=0.0,
            available=False,
            error="configured storage.check_mount is not a mount point",
        )
    return StorageSnapshot.from_statvfs(mount)


def evaluate(config: Config, current: StorageSnapshot) -> ThresholdDecision:
    if not current.available:
        return ThresholdDecision(
            level="none",
            used_percent=current.used_percent,
            reason=(
                f"storage check mount {current.mount} is unavailable "
                f"({current.error or 'unknown error'}); automatic cleanup skipped"
            ),
            should_cleanup=False,
            aggressive=False,
            critical=False,
        )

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
    promoted_by_free_space = low_free and level in {"none", "warning"}
    if promoted_by_free_space:
        level = "routine"

    reason_map = {
        "none": f"filesystem at {pct:.1f}%; below warning threshold {s.warning_percent}%",
        "warning": f"filesystem at {pct:.1f}%; warning threshold {s.warning_percent}% reached",
        "routine": f"filesystem at {pct:.1f}%; routine cleanup threshold {s.routine_percent}% reached",
        "aggressive": f"filesystem at {pct:.1f}%; aggressive cleanup threshold {s.aggressive_percent}% reached",
        "critical": f"filesystem at {pct:.1f}%; critical threshold {s.critical_percent}% reached",
    }
    if promoted_by_free_space:
        reason = (
            f"filesystem at {pct:.1f}%; free space "
            f"{current.available_bytes / 1024**3:.1f} GiB below minimum "
            f"{s.min_free_gib} GiB, promoting to routine cleanup"
        )
    else:
        reason = reason_map[level]
        if low_free:
            reason += (
                f" (free space {current.available_bytes / 1024**3:.1f} GiB below "
                f"minimum {s.min_free_gib} GiB)"
            )
    return ThresholdDecision(
        level=level,
        used_percent=pct,
        reason=reason,
        should_cleanup=level in {"routine", "aggressive", "critical"},
        aggressive=level in {"aggressive", "critical"},
        critical=level == "critical",
    )
