from __future__ import annotations

import json
import shlex
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from .config import Config
from .docker import CommandRunner, dir_size
from .model import CacheUsage, Decision, human_bytes, utcnow
from .t3state import T3Snapshot


@dataclass(slots=True)
class CacheScan:
    entries: list[CacheUsage] = field(default_factory=list)
    playwright_protected: set[str] = field(default_factory=set)
    playwright_referenced: set[str] = field(default_factory=set)
    warnings: list[str] = field(default_factory=list)

    @property
    def total_bytes(self) -> int:
        return sum(entry.bytes for entry in self.entries)

    def by_name(self, name: str) -> CacheUsage | None:
        return next((entry for entry in self.entries if entry.name == name), None)


CACHE_SPECS: list[tuple[str, str, str]] = [
    # name, config path attribute, native tool hint
    ("npm", "npm_cache", "npm cache"),
    ("uv", "uv_cache", "uv cache"),
    ("pip", "pip_cache", "pip cache"),
    ("playwright", "playwright_cache", "playwright uninstall"),
    ("corepack", "corepack_cache", "corepack cache"),
    ("pnpm", "pnpm_store", "pnpm store prune"),
    ("yarn", "yarn_cache", "yarn cache"),
]


def _browser_sort_key(name: str) -> tuple[str, int]:
    stem, _, revision = name.rpartition("-")
    try:
        return stem, int(revision)
    except ValueError:
        return name, 0


def playwright_referenced_dirs(snapshot: T3Snapshot) -> set[str]:
    """Return cache directory names needed by active projects.

    Failure to read any active project manifest protects every browser version.
    """
    referenced: set[str] = set()
    paths: set[str] = set()
    for thread in snapshot.threads.values():
        if thread.id not in snapshot.active_thread_ids or not thread.worktree_path:
            continue
        paths.add(thread.worktree_path)
    for project in snapshot.projects.values():
        if project.workspace_root:
            paths.add(project.workspace_root)
    for base in paths:
        for relative in (
            "node_modules/playwright-core/browsers.json",
            "node_modules/playwright/browsers.json",
        ):
            manifest = Path(base) / relative
            if not manifest.is_file():
                continue
            try:
                data = json.loads(manifest.read_text())
            except (OSError, ValueError):
                # Unknown dependencies: protect everything.
                return set()
            # A syntactically valid manifest of the wrong shape is not an empty
            # dependency list; protect every browser rather than crash the sweep.
            if not isinstance(data, dict):
                return set()
            browsers = data.get("browsers")
            if not isinstance(browsers, list):
                return set()
            for browser in browsers:
                if not isinstance(browser, dict):
                    return set()
                name = str(browser.get("name") or "")
                revision = browser.get("revision")
                if not name or revision is None:
                    continue
                cache_name = name.replace("-", "_")
                referenced.add(f"{cache_name}-{revision}")
                referenced.add(f"{name}-{revision}")
    return referenced


def scan_caches(
    config: Config, snapshot: T3Snapshot, *, include_sizes: bool = True
) -> CacheScan:
    result = CacheScan()
    if config.caches.enabled:
        for name, attr, hint in CACHE_SPECS:
            path = Path(getattr(config.paths, attr))
            exists = path.exists()
            size = dir_size(path) if exists and include_sizes else 0
            detail = hint
            if name == "playwright" and exists:
                versions = sorted(
                    (entry.name for entry in path.iterdir() if entry.is_dir()),
                    key=_browser_sort_key,
                )
                detail = ", ".join(versions) if versions else "empty"
            result.entries.append(CacheUsage(name, str(path), size, exists, detail))
    result.playwright_referenced = playwright_referenced_dirs(snapshot)
    if result.playwright_referenced:
        result.playwright_protected = set(result.playwright_referenced)
    return result


def _cache_enabled(config: Config, name: str) -> bool:
    return config.caches.enabled and bool(getattr(config.caches, name, False))


def _cache_action(template: str, path: str) -> str:
    return "cmd:" + template.format(path=shlex.quote(path))


def plan_caches(
    config: Config,
    scan: CacheScan,
    level: str,
    now: datetime | None = None,
    *,
    include_sizes: bool = True,
) -> list[Decision]:
    now = now or utcnow()
    aggressive = level in {"aggressive", "critical"}
    decisions: list[Decision] = []
    for entry in scan.entries:
        if not entry.exists:
            continue
        if not _cache_enabled(config, entry.name):
            continue
        if entry.name == "npm":
            if aggressive and config.caches.aggressive_npm_clean:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "npm cache clean --force (aggressive policy)",
                        bytes=entry.bytes,
                        action=_cache_action(
                            "npm cache clean --force --cache {path}", entry.path
                        ),
                    )
                )
            else:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "npm cache verify (native garbage collection; keeps reusable tarballs)",
                        bytes=entry.bytes,
                        action=_cache_action("npm cache verify --cache {path}", entry.path),
                    )
                )
        elif entry.name == "uv":
            if aggressive and config.caches.aggressive_uv_clean:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "uv cache clean (aggressive policy)",
                        bytes=entry.bytes,
                        action=_cache_action("uv cache clean --cache-dir {path}", entry.path),
                    )
                )
            else:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "uv cache prune (native; removes dangling entries and stale environments)",
                        bytes=entry.bytes,
                        action=_cache_action("uv cache prune --cache-dir {path}", entry.path),
                    )
                )
        elif entry.name == "pip":
            if aggressive:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "pip cache purge (aggressive policy)",
                        bytes=entry.bytes,
                        action=_cache_action(
                            "python3 -m pip cache purge --cache-dir {path}", entry.path
                        ),
                    )
                )
        elif entry.name == "corepack":
            if aggressive and config.caches.aggressive_corepack_clean:
                decisions.append(
                    Decision(
                        "cache",
                        entry.path,
                        "planned",
                        "corepack cache clean (aggressive policy; package managers re-download)",
                        bytes=entry.bytes,
                        action=_cache_action(
                            "/usr/bin/env COREPACK_HOME={path} corepack cache clean",
                            entry.path,
                        ),
                    )
                )
        elif entry.name == "pnpm":
            decisions.append(
                Decision(
                    "cache",
                    entry.path,
                    "planned",
                    "pnpm store prune (native; removes unreferenced packages)",
                    bytes=entry.bytes,
                    action=_cache_action(
                        "pnpm store prune --store-dir {path}", entry.path
                    ),
                )
            )
        elif entry.name == "yarn" and aggressive:
            decisions.append(
                Decision(
                    "cache",
                    entry.path,
                    "planned",
                    "yarn cache clean (aggressive policy)",
                    bytes=entry.bytes,
                    action=_cache_action(
                        "yarn cache clean --cache-folder {path}", entry.path
                    ),
                )
            )
        elif entry.name == "playwright":
            decisions.extend(
                _plan_playwright(
                    config, entry, scan, aggressive, now, include_sizes=include_sizes
                )
            )
    return decisions


def _plan_playwright(
    config: Config,
    entry: CacheUsage,
    scan: CacheScan,
    aggressive: bool,
    now: datetime,
    *,
    include_sizes: bool = True,
) -> list[Decision]:
    root = Path(entry.path)
    if not root.is_dir():
        return []
    referenced = scan.playwright_referenced
    if not referenced:
        # No active project told us which revision it needs. protect instead of guessing.
        return [
            Decision(
                "cache",
                entry.path,
                "kept",
                "active project browser revisions could not be determined; keeping all Playwright browsers",
                bytes=entry.bytes,
            )
        ]
    decisions: list[Decision] = []
    for child in sorted(root.iterdir(), key=lambda p: _browser_sort_key(p.name)):
        if not child.is_dir() or child.is_symlink():
            continue
        size = dir_size(child) if include_sizes else 0
        if child.name in referenced or any(child.name.startswith(name + "-") for name in referenced):
            decisions.append(
                Decision(
                    "cache",
                    str(child),
                    "kept",
                    "browser revision is referenced by an active project",
                    bytes=size,
                )
            )
            continue
        try:
            mtime = datetime.fromtimestamp(child.stat().st_mtime, tz=now.tzinfo)
        except OSError:
            decisions.append(
                Decision(
                    "cache",
                    str(child),
                    "kept",
                    "browser revision modification time is unknown; refusing to assume it is old",
                    bytes=size,
                )
            )
            continue
        age_days = (now - mtime).total_seconds() / 86400
        if age_days < config.retention.playwright_days:
            decisions.append(
                Decision(
                    "cache",
                    str(child),
                    "kept",
                    f"browser revision is {age_days:.1f} days old; retention is {config.retention.playwright_days} days",
                    bytes=size,
                )
            )
            continue
        if not aggressive:
            decisions.append(
                Decision(
                    "cache",
                    str(child),
                    "kept",
                    "unreferenced browser revision; removal requires aggressive cleanup",
                    bytes=size,
                )
            )
            continue
        decisions.append(
            Decision(
                "cache",
                str(child),
                "planned",
                "unreferenced browser revision older than retention",
                bytes=size,
                action="remove-browser",
            )
        )
    return decisions


def execute_cache_decision(
    decision: Decision,
    runner: CommandRunner,
    dry_run: bool,
) -> None:
    if decision.outcome != "planned":
        return
    action = decision.action or ""
    if dry_run:
        decision.outcome = "planned"
        decision.reason += " [dry-run]"
        return
    if action.startswith("cmd:"):
        command = action[4:]
        argv = shlex.split(command)
        before = dir_size(Path(decision.name)) if Path(decision.name).exists() else 0
        result = runner.run(argv, timeout=600)
        after = dir_size(Path(decision.name)) if Path(decision.name).exists() else 0
        if result.ok:
            decision.outcome = "removed"
            decision.bytes = max(0, before - after)
            decision.reason += f" (freed {human_bytes(decision.bytes)})"
        else:
            decision.outcome = "failed"
            decision.error = (result.stderr or result.stdout).strip()[:2000]
    else:
        # Filesystem paths are removed only by the executor's revalidating
        # Playwright handler, never straight from a planned decision.
        decision.outcome = "failed"
        decision.error = f"unsupported cache action {action!r}"
