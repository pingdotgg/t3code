from __future__ import annotations

import json
import os
import shlex
import stat
from collections.abc import Callable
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


_PLAYWRIGHT_PACKAGES = (
    "node_modules/playwright-core",
    "node_modules/playwright",
)


def _playwright_manifests(base: Path) -> tuple[list[Path], bool]:
    """Return readable browser manifests and whether discovery is incomplete.

    A project can install `playwright` without a hoisted `playwright-core`
    directory, as pnpm's isolated layout does. Resolve the manifest through the
    installed package's own dependency directory before declaring it absent.
    """
    packages = [base / relative for relative in _PLAYWRIGHT_PACKAGES]
    candidates = [
        base / "node_modules" / "playwright-core" / "browsers.json",
        base / "node_modules" / "playwright" / "browsers.json",
    ]
    installed = False
    for package in packages:
        try:
            package.lstat()
        except FileNotFoundError:
            continue
        installed = True
        resolved = package.resolve(strict=True)
        # npm can nest a dependency inside the package; pnpm links it as
        # a sibling of playwright under the virtual store's node_modules.
        candidates.extend(
            (
                resolved / "node_modules" / "playwright-core" / "browsers.json",
                resolved.parent / "playwright-core" / "browsers.json",
            )
        )

    manifests: list[Path] = []
    seen: set[str] = set()
    for candidate in candidates:
        try:
            resolved = candidate.resolve(strict=True)
        except FileNotFoundError:
            continue
        if str(resolved) not in seen:
            seen.add(str(resolved))
            manifests.append(resolved)
    # An installed Playwright whose manifest cannot be found is incomplete
    # evidence, not an empty dependency list.
    return manifests, installed and not manifests


def _read_playwright_manifest(path: Path) -> object:
    # A FIFO or oversized file must not block or exhaust an audit.
    limit = 1024 * 1024
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags), "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("manifest is not a regular file")
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError("manifest exceeds size limit")
    return json.loads(data.decode("utf-8"))


def playwright_referenced_dirs(
    snapshot: T3Snapshot, warnings: list[str] | None = None
) -> set[str]:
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

    def malformed(manifest: Path) -> set[str]:
        if warnings is not None:
            warnings.append(f"malformed Playwright manifest {manifest}")
        return set()

    for base in sorted(paths):
        try:
            manifests, unresolved = _playwright_manifests(Path(base))
        except (OSError, RuntimeError, ValueError) as exc:
            if warnings is not None:
                warnings.append(f"could not discover Playwright manifests under {base}: {exc}")
            return set()
        if unresolved:
            if warnings is not None:
                warnings.append(f"could not locate a Playwright manifest under {base}")
            return set()
        for manifest in manifests:
            try:
                data = _read_playwright_manifest(manifest)
            except (OSError, ValueError, RecursionError) as exc:
                if warnings is not None:
                    warnings.append(f"could not read Playwright manifest {manifest}: {exc}")
                return set()
            # A syntactically valid manifest of the wrong shape is not an empty
            # dependency list; protect every browser rather than crash the sweep.
            if not isinstance(data, dict):
                return malformed(manifest)
            browsers = data.get("browsers")
            if not isinstance(browsers, list):
                return malformed(manifest)
            for browser in browsers:
                if not isinstance(browser, dict):
                    return malformed(manifest)
                name = browser.get("name")
                revision = browser.get("revision")
                if not isinstance(name, str) or not name.strip():
                    return malformed(manifest)
                if isinstance(revision, bool) or not isinstance(revision, (int, str)):
                    return malformed(manifest)
                revision_text = str(revision).strip()
                if not revision_text:
                    return malformed(manifest)
                clean_name = name.strip()
                cache_name = clean_name.replace("-", "_")
                referenced.add(f"{cache_name}-{revision_text}")
                referenced.add(f"{clean_name}-{revision_text}")
    return referenced


def scan_caches(
    config: Config, snapshot: T3Snapshot, *, include_sizes: bool = True
) -> CacheScan:
    result = CacheScan()
    if config.caches.enabled:
        for name, attr, hint in CACHE_SPECS:
            path = Path(getattr(config.paths, attr))
            exists = False
            size = 0
            detail = hint
            try:
                exists = path.exists()
                if name == "playwright" and exists and not path.is_dir():
                    result.warnings.append(
                        f"Playwright cache path {path} is not a directory; skipping it"
                    )
                    exists = False
                if exists and include_sizes:
                    size = dir_size(path)
                if name == "playwright" and exists:
                    try:
                        versions = sorted(
                            (entry.name for entry in path.iterdir() if entry.is_dir()),
                            key=_browser_sort_key,
                        )
                    except OSError as exc:
                        result.warnings.append(
                            f"could not list Playwright cache {path}: {exc}"
                        )
                        detail = "unreadable"
                    else:
                        detail = ", ".join(versions) if versions else "empty"
            except OSError as exc:
                # An unreadable cache must not abort the sweep and block other
                # cache cleanup. Report it and continue with the next cache.
                result.warnings.append(f"could not inspect cache {path}: {exc}")
                exists = False
                size = 0
            result.entries.append(CacheUsage(name, str(path), size, exists, detail))
    result.playwright_referenced = playwright_referenced_dirs(snapshot, result.warnings)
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
                    config, entry, scan, now, include_sizes=include_sizes
                )
            )
    return decisions


def _plan_playwright(
    config: Config,
    entry: CacheUsage,
    scan: CacheScan,
    now: datetime,
    *,
    include_sizes: bool = True,
) -> list[Decision]:
    try:
        root = Path(entry.path)
        children = sorted(root.iterdir(), key=lambda p: _browser_sort_key(p.name))
        children = [child for child in children if not child.is_symlink() and child.is_dir()]
        sizes = {child: dir_size(child) for child in children} if include_sizes else {}
    except OSError as exc:
        warning = f"could not list Playwright cache {entry.path}: {exc}"
        if warning not in scan.warnings:
            scan.warnings.append(warning)
        return [Decision("cache", entry.path, "kept", warning, bytes=entry.bytes)]
    referenced = scan.playwright_referenced
    if not referenced:
        # No active project told us which revision it needs. protect instead of guessing.
        reason = (
            "active project browser revisions could not be determined; "
            "keeping all Playwright browsers"
        )
        decisions: list[Decision] = []
        for child in children:
            decisions.append(
                Decision(
                    "cache",
                    str(child),
                    "kept",
                    reason,
                    bytes=sizes.get(child, 0),
                )
            )
        if decisions:
            return decisions
        return [
            Decision(
                "cache",
                entry.path,
                "kept",
                reason,
                bytes=entry.bytes,
            )
        ]
    decisions: list[Decision] = []
    for child in children:
        size = sizes.get(child, 0)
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
        decisions.append(
            Decision(
                "cache",
                str(child),
                "kept",
                "unreferenced browser directory past retention; report-only",
                bytes=size,
                metadata={"reportOnly": True},
            )
        )
    return decisions


def execute_cache_decision(
    decision: Decision,
    runner: CommandRunner,
    dry_run: bool,
    *,
    include_sizes: bool = True,
    before_action: Callable[[], bool] | None = None,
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
        path = Path(decision.name)
        before = dir_size(path) if include_sizes and path.exists() else 0
        if before_action is not None and not before_action():
            return
        result = runner.run(argv, timeout=600)
        after = dir_size(path) if include_sizes and path.exists() else 0
        if result.ok:
            decision.outcome = "removed"
            if include_sizes:
                decision.bytes = max(0, before - after)
                decision.reason += f" (freed {human_bytes(decision.bytes)})"
            else:
                decision.bytes = 0
                decision.reason += " (reclaimed bytes not measured)"
        else:
            decision.outcome = "failed"
            decision.error = (result.stderr or result.stdout).strip()[:2000]
    else:
        # Filesystem paths are removed only by the executor's revalidating
        # Playwright handler, never straight from a planned decision.
        decision.outcome = "failed"
        decision.error = f"unsupported cache action {action!r}"
