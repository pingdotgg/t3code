from __future__ import annotations

import argparse
import json
import os
import shlex
import sys
from dataclasses import fields
from datetime import datetime
from pathlib import Path

from .adoption import (
    AdoptionError,
    build_adoption,
    find_target,
    register_adoption,
)
from .config import Config, ConfigError, PathsConfig, load_config
from .docker import CommandRunner, DockerClient
from .executor import build_plan, print_report, run_cleanup
from .model import (
    Ownership,
    Report,
    human_bytes,
    iso,
    ownership_problem,
    resource_identity,
    utcnow,
)
from .registry import Registry, RegistryError
from .reporting import FileLock, LockBusy, send_alert
from .storage import evaluate, snapshot
from .t3state import load_t3_snapshot

DEFAULT_CONFIG = "/etc/t3code/resource-lifecycle.toml"


def _load(args: argparse.Namespace) -> Config:
    path = args.config or os.environ.get("T3_LIFECYCLE_CONFIG")
    if not path and Path(DEFAULT_CONFIG).exists():
        path = DEFAULT_CONFIG
    if args.base_dir and not path:
        config = load_config()
        config.paths = PathsConfig(base_dir=args.base_dir).resolve()
        return config
    config = load_config(path)
    if args.base_dir and path:
        old_base = os.path.realpath(os.path.expanduser(config.paths.base_dir))
        new_base = os.path.realpath(os.path.expanduser(args.base_dir))
        if old_base != new_base:
            for field in fields(PathsConfig):
                if field.name == "base_dir":
                    continue
                value = getattr(config.paths, field.name)
                value_real = os.path.realpath(os.path.expanduser(value))
                try:
                    contained = (
                        value_real != old_base
                        and os.path.commonpath([value_real, old_base]) == old_base
                    )
                except ValueError:
                    contained = False
                if contained:
                    relative = os.path.relpath(value_real, old_base)
                    setattr(
                        config.paths,
                        field.name,
                        os.path.join(new_base, relative),
                    )
            config.paths.base_dir = new_base
    return config


def _add_common(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--config", help="TOML config file")
    parser.add_argument("--base-dir", help="T3 Code base directory (default /opt/t3code)")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--no-sizes", action="store_true", help="skip recursive size measurement")
    parser.add_argument("--no-docker", action="store_true", help="skip Docker inspection")
    parser.add_argument("--no-caches", action="store_true", help="skip package cache inspection")


def cmd_audit(args: argparse.Namespace) -> int:
    config = _load(args)
    # Audit is strictly read-only: no lock file, report, journal, or registry write.
    result = run_cleanup(
        config,
        mode="audit",
        dry_run=True,
        docker=not args.no_docker,
        caches=not args.no_caches,
        include_sizes=not args.no_sizes,
    )
    if args.json:
        print(result.report.to_json())
    else:
        print_report(result.report)
    return 0


def cmd_clean(args: argparse.Namespace) -> int:
    config = _load(args)
    dry_run = not args.apply
    if config.safety.dry_run and args.apply and not args.force:
        print(
            "refusing to apply: safety.dry_run is true in config; pass --force to override",
            file=sys.stderr,
        )
        return 2
    with _lock(config, blocking=False):
        result = run_cleanup(
            config,
            mode="manual",
            dry_run=dry_run,
            docker=not args.no_docker,
            caches=not args.no_caches,
            include_sizes=not args.no_sizes,
        )
    if args.json:
        print(result.report.to_json())
    else:
        print_report(result.report)
        if result.report_path:
            print(f"report: {result.report_path}")
    return 1 if result.report.errors else 0


def cmd_auto(args: argparse.Namespace) -> int:
    """Entry point for the timer: cleanup only when a threshold is reached."""
    config = _load(args)
    current = snapshot(config)
    threshold = evaluate(config, current)
    if not threshold.should_cleanup:
        payload = {
            "at": iso(utcnow()),
            "level": threshold.level,
            "usedPercent": current.used_percent,
            "action": "none",
            "reason": threshold.reason,
        }
        # Warning-level alerts are reporting-only: send them without running any
        # cleanup, but do not suppress the configured webhook/command.
        if threshold.level == "warning":
            alert_report = Report(
                schema=1,
                mode="automatic",
                dry_run=config.safety.dry_run,
                started_at=utcnow(),
                finished_at=utcnow(),
                storage_before=current,
                storage_after=current,
                threshold={
                    "level": threshold.level,
                    "usedPercent": threshold.used_percent,
                    "reason": threshold.reason,
                    "warningPercent": config.storage.warning_percent,
                    "routinePercent": config.storage.routine_percent,
                    "aggressivePercent": config.storage.aggressive_percent,
                    "criticalPercent": config.storage.critical_percent,
                },
            )
            errors = send_alert(config, alert_report)
            if errors:
                payload["alertErrors"] = errors
                for error in errors:
                    print(f"alert delivery failed: {error}", file=sys.stderr)
                print(json.dumps(payload) if args.json else threshold.reason)
                return 1
        print(json.dumps(payload) if args.json else threshold.reason)
        return 0
    with _lock(config, blocking=False):
        result = run_cleanup(
            config,
            mode="automatic",
            dry_run=config.safety.dry_run,
            docker=not args.no_docker,
            caches=not args.no_caches,
            include_sizes=not args.no_sizes,
        )
    if args.json:
        print(result.report.to_json())
    else:
        print_report(result.report)
    return 1 if result.report.errors else 0


def cmd_inventory(args: argparse.Namespace) -> int:
    config = _load(args)
    runner = CommandRunner()
    plan = build_plan(
        config,
        runner,
        include_sizes=not args.no_sizes,
        docker=not args.no_docker,
        caches=not args.no_caches,
    )
    if args.json:
        print(json.dumps(plan.inventory, indent=2))
        return 0
    inv = plan.inventory
    current = snapshot(config)
    print("T3 resource inventory")
    print(f"  base dir: {config.paths.base_dir}")
    print(f"  threshold: {inv['threshold']['level']} - {inv['threshold']['reason']}")
    print(
        f"  storage: {human_bytes(current.used_bytes)} used of {human_bytes(current.total_bytes)} "
        f"({current.used_percent}%), {human_bytes(current.available_bytes)} available"
    )
    t3 = inv["t3"]
    print(
        f"  T3: {t3['threads']} threads, {t3['activeThreads']} active, "
        f"{t3['projects']} projects (db available: {t3['available']})"
    )
    docker = inv.get("docker") or {}
    if docker:
        print(
            f"  Docker: {docker['containers']} containers ({docker['runningContainers']} running), "
            f"{docker['volumes']} volumes ({docker['unownedVolumes']} unowned), "
            f"{docker['images']} images, {docker['networks']} networks"
        )
    for entry in inv["caches"]:
        if entry["exists"]:
            print(f"  cache {entry['name']}: {human_bytes(entry['bytes'])} at {entry['path']}")
    wt = inv["worktrees"]
    print(
        f"  worktrees: {wt['referenced']} referenced, {wt['orphans']} orphans, {wt['dirty']} dirty"
    )
    if plan.warnings:
        print("warnings:")
        for warning in plan.warnings:
            print(f"  - {warning}")
    return 0


def cmd_adopt(args: argparse.Namespace) -> int:
    """Explicitly record ownership for pre-existing resources (migration path)."""
    config = _load(args)
    if not args.confirm:
        print(
            "adoption registers a resource as T3-managed and makes it eligible for later "
            "cleanup; re-run with --confirm after verifying it is safe",
            file=sys.stderr,
        )
        return 2
    runner = CommandRunner()
    client = DockerClient(runner)
    inventory = client.inventory(measure_volumes=False)
    if inventory.errors:
        print("Docker inspection failed:", "; ".join(inventory.errors), file=sys.stderr)
        return 1
    try:
        with _lock(config, blocking=False):
            state = load_t3_snapshot(config)
            target = find_target(inventory, args.kind, args.name)
            ownership = build_adoption(
                config,
                state,
                target,
                task_id=args.task_id,
                lifecycle=args.lifecycle,
                role=args.role,
                project_id=args.project_id,
                worktree_id=args.worktree_id,
                session_id=args.session_id,
            )
            registry = Registry.load(config.registry_path)
            register_adoption(registry, target, ownership, replace=args.replace)
            registry.save()
    except LockBusy as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except AdoptionError as exc:
        print(f"adoption refused: {exc}", file=sys.stderr)
        return 1
    except RegistryError as exc:
        print(f"adoption refused: {exc}", file=sys.stderr)
        return 1
    print(f"adopted {target.kind} {target.name} for task {ownership.task_id}")
    print(f"registry: {config.registry_path}")
    print(
        "note: Docker labels on existing resources cannot be changed in place; "
        "this registry is the authoritative ownership record for them"
    )
    return 0


def cmd_release(args: argparse.Namespace) -> int:
    config = _load(args)
    try:
        with _lock(config, blocking=False):
            registry = Registry.load(config.registry_path)
            removed = registry.remove(args.kind, args.name)
            if removed:
                registry.save()
    except LockBusy as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RegistryError as exc:
        print(f"release refused: {exc}", file=sys.stderr)
        return 1
    if removed:
        print(f"released {args.kind} {args.name}")
    else:
        print(f"{args.kind} {args.name} was not registered", file=sys.stderr)
    return 0 if removed else 1


def cmd_verify(args: argparse.Namespace) -> int:
    """Check registry entries still exist and still describe the same resources."""
    config = _load(args)
    registry = Registry.load(config.registry_path)
    if registry.load_failed:
        for warning in registry.warnings:
            print(warning, file=sys.stderr)
        return 1
    runner = CommandRunner()
    client = DockerClient(runner)
    inventory = client.inventory(measure_volumes=False)
    if inventory.errors:
        print("Docker inspection failed:", "; ".join(inventory.errors), file=sys.stderr)
        return 1
    live: dict[str, dict[str, str]] = {
        "container": {
            c.name: resource_identity(
                "container", c.name, docker_id=c.id, created_at=c.created_at
            )
            for c in inventory.containers
        },
        "volume": {
            v.name: resource_identity(
                "volume", v.name, docker_id=v.instance_id, created_at=v.created_at
            )
            for v in inventory.volumes
        },
        "network": {
            n.name: resource_identity(
                "network", n.name, docker_id=n.id, created_at=n.created_at
            )
            for n in inventory.networks
        },
        "image": {
            i.id: resource_identity(
                "image", i.id, docker_id=i.id, created_at=i.created_at
            )
            for i in inventory.images
        },
    }
    missing: list[str] = []
    invalid: list[tuple[str, str]] = []
    for key, ownership in sorted(registry.resources.items()):
        kind, _, name = key.partition(":")
        identity = live.get(kind, {}).get(name)
        if identity is None:
            missing.append(key)
            continue
        problem = ownership_problem(
            ownership,
            kind=kind,
            owner=config.labels.owner,
            identity=identity,
            require_retired=False,
        )
        if problem:
            invalid.append((key, problem))
    if missing or invalid:
        if missing:
            print("registry entries no longer present on the host:")
            for key in missing:
                print(f"  {key}")
        if invalid:
            print("registry entries are not cleanup-eligible:")
            for key, problem in invalid:
                print(f"  {key}: {problem}")
        return 1
    print(f"registry verified: {len(registry.resources)} resource(s)")
    return 0


def cmd_labels(args: argparse.Namespace) -> int:
    config = _load(args)
    ownership = Ownership(
        managed=True,
        owner=config.labels.owner,
        project_id=args.project_id or "",
        worktree_id=args.worktree_id or "",
        task_id=args.task_id or "",
        session_id=args.session_id or "",
        resource_type=args.kind,
        role=args.role or "",
        created_at=utcnow(),
        lifecycle=args.state,
        verified=True,
    )
    labels = ownership.labels(config.labels.prefix)
    if args.format == "json":
        print(json.dumps(labels, indent=2))
    elif args.format == "args":
        print(
            " ".join(
                f"--label {shlex.quote(f'{key}={value}')}"
                for key, value in labels.items()
            )
        )
    else:
        for key, value in labels.items():
            print(f"{key}={value}")
    return 0


def cmd_show(args: argparse.Namespace) -> int:
    config = _load(args)
    path = Path(args.report) if args.report else config.state_path / "latest.json"
    if not path.exists():
        print(f"no report at {path}", file=sys.stderr)
        return 1
    print(path.read_text())
    return 0


def _lock(config: Config, blocking: bool):
    return FileLock(config.state_path / "cleanup.lock", blocking=blocking)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="t3-lifecycle",
        description=(
            "Ownership-aware storage lifecycle for T3 Code hosts. "
            "Never deletes unowned Docker resources."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    audit = sub.add_parser("audit", help="report what would be cleaned (never mutates)")
    _add_common(audit)
    audit.set_defaults(func=cmd_audit)

    clean = sub.add_parser("clean", help="run a cleanup sweep (dry-run unless --apply)")
    _add_common(clean)
    clean.add_argument("--apply", action="store_true", help="actually remove resources")
    clean.add_argument("--force", action="store_true", help="apply despite safety.dry_run")
    clean.set_defaults(func=cmd_clean)

    auto = sub.add_parser("auto", help="run only when a storage threshold is reached")
    _add_common(auto)
    auto.set_defaults(func=cmd_auto)

    inventory = sub.add_parser("inventory", help="show storage and resource inventory")
    _add_common(inventory)
    inventory.set_defaults(func=cmd_inventory)

    adopt = sub.add_parser("adopt", help="register ownership for an existing Docker resource")
    adopt.add_argument("kind", choices=["container", "volume", "network", "image"])
    adopt.add_argument("name")
    adopt.add_argument("--task-id", default="")
    adopt.add_argument("--project-id", default="")
    adopt.add_argument("--worktree-id", default="")
    adopt.add_argument("--session-id", default="")
    adopt.add_argument("--role", default="")
    adopt.add_argument(
        "--lifecycle",
        choices=["active", "retired"],
        default="active",
        help="active keeps the resource protected; retired makes it cleanup-eligible",
    )
    adopt.add_argument(
        "--replace",
        action="store_true",
        help="overwrite an existing record for the same identity",
    )
    adopt.add_argument("--confirm", action="store_true")
    adopt.add_argument("--config")
    adopt.add_argument("--base-dir")
    adopt.set_defaults(func=cmd_adopt)

    release = sub.add_parser("release", help="forget a registered ownership record")
    release.add_argument("kind", choices=["container", "volume", "network", "image"])
    release.add_argument("name")
    release.add_argument("--config")
    release.add_argument("--base-dir")
    release.set_defaults(func=cmd_release)

    verify = sub.add_parser("verify", help="check registry entries against the live host")
    verify.add_argument("--config")
    verify.add_argument("--base-dir")
    verify.set_defaults(func=cmd_verify)

    labels = sub.add_parser("labels", help="print ownership labels for new resources")
    labels.add_argument("--task-id", default="")
    labels.add_argument("--project-id", default="")
    labels.add_argument("--worktree-id", default="")
    labels.add_argument("--session-id", default="")
    labels.add_argument("--role", default="")
    labels.add_argument("--kind", default="volume")
    labels.add_argument("--state", choices=["active", "retired"], default="active")
    labels.add_argument("--format", choices=["env", "args", "json"], default="env")
    labels.add_argument("--config")
    labels.add_argument("--base-dir")
    labels.set_defaults(func=cmd_labels)

    show = sub.add_parser("show", help="print the latest or a specific report")
    show.add_argument("report", nargs="?")
    show.add_argument("--config")
    show.add_argument("--base-dir")
    show.set_defaults(func=cmd_show)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except ConfigError as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return 2
    except LockBusy as exc:
        print(f"cleanup already running: {exc}", file=sys.stderr)
        return 75
    except FileNotFoundError as exc:
        print(f"missing dependency: {exc}", file=sys.stderr)
        return 127
    except OSError as exc:
        print(f"file operation failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
