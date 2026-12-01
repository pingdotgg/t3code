from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from t3lifecycle.caches import CacheScan, CacheUsage, plan_caches, scan_caches
from t3lifecycle.config import (
    CacheConfig,
    Config,
    PathsConfig,
    RetentionConfig,
    SafetyConfig,
    StorageConfig,
)
from t3lifecycle.docker import CommandResult
from t3lifecycle.executor import run_cleanup
from t3lifecycle.model import (
    Decision,
    DockerContainer,
    DockerImage,
    DockerInventory,
    DockerNetwork,
    DockerVolume,
    LabelSet,
    Ownership,
    Project,
    StorageSnapshot,
    Thread,
    WorktreeState,
)
from t3lifecycle.policy import (
    CleanupContext,
    plan_build_cache,
    plan_containers,
    plan_images,
    plan_networks,
    plan_volumes,
)
from t3lifecycle.registry import Registry
from t3lifecycle.reporting import FileLock, LockBusy
from t3lifecycle.storage import evaluate
from t3lifecycle.t3state import T3Snapshot
from t3lifecycle.worktrees import WorktreeAudit, audit_scratch, plan_worktrees

NOW = datetime.now(timezone.utc)
OLD = NOW - timedelta(days=60)


def make_config(root: Path, **safety) -> Config:
    config = Config()
    config.paths = PathsConfig(
        base_dir=str(root),
        state_dir=str(root / "state"),
        worktrees_dir=str(root / "worktrees"),
        scratch_dir=str(root / "scratch"),
        npm_cache=str(root / "caches" / "npm"),
        uv_cache=str(root / "caches" / "uv"),
        pip_cache=str(root / "caches" / "pip"),
        playwright_cache=str(root / "caches" / "playwright"),
        corepack_cache=str(root / "caches" / "corepack"),
        pnpm_store=str(root / "caches" / "pnpm"),
        yarn_cache=str(root / "caches" / "yarn"),
    ).resolve()
    config.storage = StorageConfig(check_mount=str(root), auto_cleanup=True)
    config.retention = RetentionConfig()
    config.safety = SafetyConfig(**{"dry_run": False, **safety})
    config.caches = CacheConfig()
    for directory in (config.paths.state_dir, config.paths.worktrees_dir, config.paths.scratch_dir):
        Path(directory).mkdir(parents=True, exist_ok=True)
    return config


def make_thread(
    thread_id: str = "thread-1",
    *,
    project_id: str = "project-1",
    worktree: str | None = None,
    deleted: bool = False,
    archived: bool = False,
    updated: datetime | None = None,
    settled: datetime | None = None,
    run_status: str | None = None,
    cwd: str | None = None,
) -> Thread:
    return Thread(
        id=thread_id,
        project_id=project_id,
        title="thread",
        worktree_path=worktree,
        branch="t3/branch",
        created_at=OLD,
        updated_at=updated,
        settled_at=settled,
        archived=archived,
        deleted=deleted,
        latest_run_status=run_status,
        session_cwds=(cwd,) if cwd else (),
    )


def make_snapshot(threads=(), active=(), projects=None) -> T3Snapshot:
    snapshot = T3Snapshot(available=True, database="test")
    for project in projects or [Project("project-1", "project", "/repo")]:
        snapshot.projects[project.id] = project
    for thread in threads:
        snapshot.threads[thread.id] = thread
        if thread.worktree_path:
            snapshot.worktree_threads.setdefault(thread.worktree_path, []).append(thread.id)
    snapshot.active_thread_ids = set(active)
    return snapshot


def managed_labels(**extra: str) -> LabelSet:
    values = {
        "io.t3code.managed": "true",
        "io.t3code.owner": "t3code",
        "io.t3code.schema": "1",
        "io.t3code.resource": "volume",
        "io.t3code.state": "active",
        **extra,
    }
    return LabelSet(values)


def container(name="c1", state="exited", labels=None, created=OLD, mounts=()):
    return DockerContainer(
        id=f"id-{name}",
        name=name,
        image="image:1",
        state=state,
        status=state,
        created_at=created,
        labels=labels or LabelSet(),
        mounts=list(mounts),
    )


def volume(
    name="v1",
    labels=None,
    created=OLD,
    in_use=(),
    content_kind="unknown",
    anonymous=False,
    size=1024,
):
    return DockerVolume(
        name=name,
        driver="local",
        labels=labels or LabelSet(),
        created_at=created,
        mountpoint="/nonexistent",
        in_use_by=tuple(in_use),
        size_bytes=size,
        content_kind=content_kind,
        anonymous=anonymous,
    )


def inventory(containers=(), volumes=(), networks=(), images=()) -> DockerInventory:
    return DockerInventory(
        containers=list(containers),
        volumes=list(volumes),
        networks=list(networks),
        images=list(images),
    )


def context(config, snapshot, registry=None, worktrees=None, level="routine") -> CleanupContext:
    return CleanupContext(
        config=config,
        snapshot=snapshot,
        registry=registry or Registry.load(config.registry_path),
        worktrees=worktrees or WorktreeAudit(),
        level=level,
        now=NOW,
    )


def outcomes(decisions: list[Decision]) -> dict[str, str]:
    return {decision.name: decision.outcome for decision in decisions}


class OwnershipTests(unittest.TestCase):
    def test_labels_roundtrip_and_registry_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            ownership = Ownership(
                managed=True,
                owner="t3code",
                project_id="project-1",
                task_id="thread-1",
                resource_type="volume",
                role="postgres",
                created_at=OLD,
                verified=True,
            )
            labels = LabelSet(ownership.labels())
            parsed = Ownership.from_labels(labels)
            self.assertTrue(parsed.managed)
            self.assertEqual(parsed.task_id, "thread-1")
            self.assertEqual(parsed.role, "postgres")
            self.assertEqual(parsed.created_at, OLD)

            registry = Registry.load(config.registry_path)
            registry.put("volume", "vol-1", ownership)
            registry.save()
            reloaded = Registry.load(config.registry_path)
            stored = reloaded.get("volume", "vol-1")
            self.assertIsNotNone(stored)
            self.assertTrue(stored.managed)
            self.assertTrue(stored.verified)
            self.assertEqual(stored.task_id, "thread-1")

    def test_malformed_schema_label_does_not_crash(self):
        ownership = Ownership.from_labels(LabelSet({"io.t3code.managed": "true", "io.t3code.schema": "x"}))
        self.assertEqual(ownership.schema, 1)

    def test_registry_rejects_unknown_config_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.toml"
            path.write_text("[safety]\nallow_unowned = true\n")
            from t3lifecycle.config import ConfigError, load_config

            with self.assertRaises(ConfigError):
                load_config(path)


class PlanningTests(unittest.TestCase):
    def test_unowned_and_anonymous_resources_are_never_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            snapshot = make_snapshot()
            inv = inventory(
                containers=[container("legacy")],
                volumes=[volume("anon", anonymous=True)],
                networks=[
                    DockerNetwork("n1", "legacy-net", "bridge", LabelSet(), OLD, containers=())
                ],
                images=[
                    DockerImage("sha256:x", "legacy", "latest", LabelSet(), OLD, 1000, (), False)
                ],
            )
            ctx = context(config, snapshot)
            decisions = (
                plan_containers(ctx, inv)
                + plan_networks(ctx, inv)
                + plan_volumes(ctx, inv)
                + plan_images(ctx, inv)
            )
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(all("unowned" in decision.reason for decision in decisions))

    def test_label_managed_volume_uses_docker_creation_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = managed_labels(**{"io.t3code.task": thread.id})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels, created=OLD)]),
            )
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-volume")

    def test_compose_project_name_alone_is_not_ownership(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = LabelSet(
                {
                    "com.docker.compose.project": "t3-smoke",
                    "io.t3code.task": thread.id,
                }
            )
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels, created=OLD)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("unowned", decisions[0].reason)

    def test_active_task_resources_are_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(updated=NOW)
            snapshot = make_snapshot([thread], active=[thread.id])
            inv = inventory(
                containers=[container("c1", labels=managed_labels(**{"io.t3code.task": thread.id}))],
                volumes=[
                    volume(
                        "v1",
                        labels=managed_labels(**{"io.t3code.task": thread.id}),
                        content_kind="postgres:16",
                    )
                ],
            )
            ctx = context(config, snapshot)
            decisions = plan_containers(ctx, inv) + plan_volumes(ctx, inv)
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(any("active" in decision.reason for decision in decisions))

    def test_stopped_container_of_retired_task_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                containers=[
                    container("c1", labels=managed_labels(**{"io.t3code.task": thread.id}))
                ]
            )
            decisions = plan_containers(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-container")

    def test_running_managed_container_is_never_removed_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                containers=[
                    container(
                        "c1", state="running", labels=managed_labels(**{"io.t3code.task": thread.id})
                    )
                ]
            )
            decisions = plan_containers(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("running", decisions[0].reason)

    def test_postgres_and_redis_data_volumes_require_explicit_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            registry = Registry.load(config.registry_path)
            for index, kind in enumerate(("postgres:16", "redis")):
                registry.put(
                    "volume",
                    f"data-{index}",
                    Ownership(
                        managed=True,
                        owner="t3code",
                        task_id=thread.id,
                        resource_type="volume",
                        role="data",
                        created_at=OLD,
                        verified=True,
                    ),
                )
            inv = inventory(
                volumes=[
                    volume("data-0", content_kind="postgres:16"),
                    volume("data-1", content_kind="redis"),
                ]
            )
            decisions = plan_volumes(context(config, snapshot, registry), inv)
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(all("allow_data_volume_removal" in decision.reason for decision in decisions))

            config.safety.allow_data_volume_removal = True
            decisions = plan_volumes(context(config, snapshot, registry), inv)
            self.assertTrue(all(decision.outcome == "planned" for decision in decisions))

    def test_data_volume_retention_is_longer_than_ordinary_volume(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.safety.allow_data_volume_removal = True
            config.retention.volume_days = 7
            config.retention.data_volume_days = 14
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            registry = Registry.load(config.registry_path)
            registry.put(
                "volume",
                "v1",
                Ownership(
                    managed=True,
                    owner="t3code",
                    task_id=thread.id,
                    resource_type="volume",
                    role="data",
                    created_at=NOW - timedelta(days=10),
                    verified=True,
                ),
            )
            decisions = plan_volumes(
                context(config, snapshot, registry),
                inventory(volumes=[volume("v1", created=NOW - timedelta(days=10), content_kind="redis")]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("retention is 14", decisions[0].reason)

    def test_unknown_creation_time_protects_resource(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                volumes=[volume("v1", created=None, labels=managed_labels(**{"io.t3code.task": thread.id}))]
            )
            decisions = plan_volumes(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("unknown", decisions[0].reason)

    def test_uncommitted_worktree_is_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "wt")
            Path(path).mkdir(parents=True)
            thread = make_thread(worktree=path)
            snapshot = make_snapshot([thread])
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=True,
                        is_git_worktree=True,
                        dirty=True,
                        dirty_reason="uncommitted changes (2 paths)",
                        thread_ids=(thread.id,),
                        active_thread_ids=(),
                        referenced=True,
                        mtime=NOW,
                        size_bytes=10,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, snapshot, NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("uncommitted", decisions[0].reason)

    def test_missing_worktree_is_reported_and_data_is_not_orphaned(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "gone")
            thread = make_thread(worktree=path, deleted=True)
            snapshot = make_snapshot([thread])
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=False,
                        is_git_worktree=False,
                        dirty=False,
                        dirty_reason="missing",
                        thread_ids=(thread.id,),
                        active_thread_ids=(),
                        referenced=True,
                        mtime=None,
                        size_bytes=0,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, snapshot, NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("missing", decisions[0].reason)

    def test_orphan_worktree_retention_and_report_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "orphan")
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=True,
                        is_git_worktree=True,
                        dirty=False,
                        dirty_reason="clean",
                        thread_ids=(),
                        active_thread_ids=(),
                        referenced=False,
                        mtime=NOW - timedelta(days=1),
                        size_bytes=10,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("retention", decisions[0].reason)

            audit.states[path].mtime = NOW - timedelta(days=30)
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("worktree_mode=report", decisions[0].reason)

            config.safety.worktree_mode = "delete-orphans"
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-orphan-worktree")

    def test_orphan_scratch_respects_retention(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            orphan = Path(config.paths.scratch_dir) / "leftover"
            orphan.mkdir()
            decisions = audit_scratch(config, make_snapshot())
            self.assertEqual(decisions[0].outcome, "kept")

    def test_image_removal_requires_aggressive_level(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                images=[
                    DockerImage(
                        "sha256:1",
                        "old",
                        "latest",
                        managed_labels(**{"io.t3code.task": thread.id}),
                        OLD,
                        1000,
                        (),
                        False,
                    )
                ]
            )
            routine = plan_images(context(config, snapshot, level="routine"), inv)
            self.assertEqual(routine[0].outcome, "kept")
            aggressive = plan_images(context(config, snapshot, level="aggressive"), inv)
            self.assertEqual(aggressive[0].outcome, "planned")

    def test_build_cache_prune_levels(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            snapshot = make_snapshot()
            routine = plan_build_cache(context(config, snapshot, level="routine"))
            critical = plan_build_cache(context(config, snapshot, level="critical"))
            self.assertIn("until=72h", routine[0].action)
            self.assertIn("until=6h", critical[0].action)


class CacheTests(unittest.TestCase):
    def test_native_cache_commands_are_preferred(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            for key in ("npm", "uv", "pnpm", "playwright", "corepack"):
                path = Path(getattr(config.paths, f"{key}_cache" if key != "pnpm" else "pnpm_store"))
                path.mkdir(parents=True)
                (path / "file").write_text("x")
            scan = CacheScan(
                entries=[
                    CacheUsage("npm", config.paths.npm_cache, 10, True),
                    CacheUsage("uv", config.paths.uv_cache, 10, True),
                    CacheUsage("pnpm", config.paths.pnpm_store, 10, True),
                ]
            )
            decisions = plan_caches(config, scan, "routine")
            actions = {decision.name: decision.action for decision in decisions}
            self.assertEqual(actions[config.paths.npm_cache], "cmd:npm cache verify")
            self.assertEqual(actions[config.paths.uv_cache], "cmd:uv cache prune")
            self.assertEqual(actions[config.paths.pnpm_store], "cmd:pnpm store prune")

    def test_playwright_referenced_revisions_are_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"browsers": [{"name": "chromium", "revision": 1255}]}))
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            cache = Path(config.paths.playwright_cache)
            (cache / "chromium-1255").mkdir(parents=True)
            (cache / "firefox-9999").mkdir()
            old = (NOW - timedelta(days=365)).timestamp()
            os.utime(cache / "firefox-9999", (old, old))
            scan = scan_caches(config, snapshot)
            decisions = plan_caches(config, scan, "critical")
            by_name = {Path(decision.name).name: decision for decision in decisions}
            self.assertEqual(by_name["chromium-1255"].outcome, "kept")
            self.assertEqual(by_name["firefox-9999"].outcome, "planned")

    def test_playwright_unreadable_manifest_protects_everything(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("{not json")
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            cache = Path(config.paths.playwright_cache)
            (cache / "chromium-1").mkdir(parents=True)
            scan = scan_caches(config, snapshot)
            self.assertEqual(scan.playwright_referenced, set())
            decisions = plan_caches(config, scan, "critical")
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))


class ThresholdTests(unittest.TestCase):
    def test_threshold_levels(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            total = 100 * 1024**3
            for percent, expected in ((60, "none"), (71, "warning"), (76, "routine"), (86, "aggressive"), (91, "critical")):
                snap = StorageSnapshot(
                    mount="/",
                    total_bytes=total,
                    used_bytes=int(total * percent / 100),
                    available_bytes=int(total * (100 - percent) / 100),
                    used_percent=percent,
                )
                self.assertEqual(evaluate(config, snap).level, expected)
                self.assertEqual(
                    evaluate(config, snap).should_cleanup,
                    expected in {"routine", "aggressive", "critical"},
                )


class FakeDockerClient:
    """Test double matched to the DockerClient surface used by the executor."""

    inventory_data = DockerInventory()
    calls: list[tuple[str, str]] = []
    fail: set[str] = set()

    def __init__(self, runner=None):
        pass

    def inventory(self, measure_volumes=True):
        return self.inventory_data

    def _result(self, action: str, target: str, extra: dict | None = None) -> CommandResult:
        self.calls.append((action, target))
        if action in self.fail:
            return CommandResult(["docker", action], 1, "", "simulated failure")
        if extra and extra.get("fail"):
            return CommandResult(["docker", action], 1, "", "simulated failure")
        return CommandResult(["docker", action], 0, target, "")

    def remove_container(self, target):
        return self._result("rm", target)

    def remove_volume(self, target):
        return self._result("volume-rm", target)

    def remove_network(self, target):
        return self._result("network-rm", target)

    def remove_image(self, target):
        return self._result("image-rm", target)


class ExecutorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.config = make_config(self.root)
        # Force the cleanup branch regardless of the real filesystem usage in CI.
        self.config.storage.warning_percent = 1
        self.config.storage.routine_percent = 2
        self.config.storage.aggressive_percent = 3
        self.config.storage.critical_percent = 4
        self.config.storage.min_free_gib = 0.0
        self.client = FakeDockerClient
        self.client.inventory_data = inventory()
        self.client.calls = []
        self.client.fail = set()

    def tearDown(self):
        self.tmp.cleanup()

    def _state_file(self, deleted: bool = True) -> None:
        make_state(self.root, deleted=deleted)

    def _run(self, **kwargs):
        with mock.patch("t3lifecycle.executor.DockerClient", self.client):
            return run_cleanup(self.config, mode="manual", **kwargs)

    def test_dry_run_never_executes_and_keeps_planned_entries(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))]
        )
        registry = Registry.load(self.config.registry_path)
        registry.put(
            "volume",
            "v1",
            Ownership(
                managed=True,
                owner="t3code",
                task_id=thread_id,
                resource_type="volume",
                created_at=OLD,
                verified=True,
            ),
        )
        registry.save()
        result = self._run(dry_run=True)
        self.assertEqual(self.client.calls, [])
        volume_entries = [d for d in result.report.decisions if d.kind == "volume"]
        self.assertEqual(volume_entries[0].outcome, "planned")
        self.assertIn("[dry-run]", volume_entries[0].reason)
        self.assertFalse((self.config.state_path / "latest.json").exists())

    def test_completion_removes_stopped_container(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(**{"io.t3code.task": thread_id}))
            ]
        )
        result = self._run(dry_run=False)
        self.assertIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "removed")
        self.assertTrue((self.config.state_path / "latest.json").exists())
        journal = (self.config.state_path / "actions.ndjson").read_text().strip()
        self.assertIn("remove-container", journal)

    def test_failure_is_recorded_without_stopping_other_actions(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.fail = {"volume-rm"}
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(**{"io.t3code.task": thread_id}))
            ],
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))],
        )
        registry = Registry.load(self.config.registry_path)
        registry.put(
            "volume",
            "v1",
            Ownership(
                managed=True,
                owner="t3code",
                task_id=thread_id,
                resource_type="volume",
                created_at=OLD,
                verified=True,
            ),
        )
        registry.save()
        result = self._run(dry_run=False)
        entries = {d.name: d for d in result.report.decisions}
        self.assertEqual(entries["c1"].outcome, "removed")
        self.assertEqual(entries["v1"].outcome, "failed")
        self.assertTrue(result.report.errors)

    def test_interruption_keeps_resource_when_task_becomes_active(self):
        self._state_file(deleted=True)
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))]
        )
        registry = Registry.load(self.config.registry_path)
        registry.put(
            "volume",
            "v1",
            Ownership(
                managed=True,
                owner="t3code",
                task_id=thread_id,
                resource_type="volume",
                created_at=OLD,
                verified=True,
            ),
        )
        registry.save()

        from t3lifecycle.t3state import load_t3_snapshot

        planned_snapshot = load_t3_snapshot(self.config)
        active_snapshot = load_t3_snapshot(self.config)
        active_snapshot.active_thread_ids = {thread_id}
        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot",
            side_effect=[planned_snapshot, active_snapshot],
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("became active", entry.reason)
        self.assertEqual(self.client.calls, [])

    def test_unowned_volume_is_reported_not_removed(self):
        self._state_file()
        self.client.inventory_data = inventory(volumes=[volume("anon", anonymous=True)])
        result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
        self.assertEqual(entry.outcome, "kept")
        self.assertEqual(self.client.calls, [])

    def test_below_threshold_does_not_execute_planned_actions(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(**{"io.t3code.task": thread_id}))
            ]
        )
        # Force a simulated low-usage filesystem by patching the threshold evaluation
        # through the storage check mount: use a fake snapshot instead.
        with mock.patch(
            "t3lifecycle.executor.evaluate",
            return_value=mock.Mock(
                level="none",
                used_percent=10.0,
                reason="below warning",
                should_cleanup=False,
                aggressive=False,
                critical=False,
            ),
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertEqual(self.client.calls, [])


class ConcurrencyTests(unittest.TestCase):
    def test_second_cleanup_cannot_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cleanup.lock"
            with FileLock(path):
                with self.assertRaises(LockBusy):
                    with FileLock(path):
                        pass
            with FileLock(path):
                pass


def make_state(root: Path, deleted: bool = True) -> None:
    userdata = root / "userdata"
    userdata.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(userdata / "statev2.sqlite")
    db.executescript(
        """
        CREATE TABLE projection_projects (
            project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT,
            runtime_mode TEXT, interaction_mode TEXT, active_provider_thread_id TEXT,
            created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT,
            payload_json TEXT, provider_instance_id TEXT, fork_run_ids_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT,
            provider_thread_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT,
            payload_json TEXT, provider_instance_id TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_sessions (
            provider_session_id TEXT, thread_id TEXT, provider TEXT, status TEXT,
            model TEXT, updated_at TEXT, payload_json TEXT, driver TEXT,
            provider_instance_id TEXT
        );
        CREATE TABLE orchestration_v2_projection_runtime_requests (
            runtime_request_id TEXT, thread_id TEXT, node_id TEXT, provider_turn_id TEXT,
            kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT
        );
        """
    )
    db.execute(
        "INSERT INTO projection_projects VALUES (?,?,?,?)",
        ("project-1", "project", str(root / "repo"), None),
    )
    deleted_at = OLD.isoformat() if deleted else None
    db.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "thread-1", "project-1", "thread", "opencode", "default", "default", None,
            OLD.isoformat(), OLD.isoformat(), None, deleted_at,
            json.dumps({"worktreePath": None, "settledAt": OLD.isoformat()}),
            None, None,
        ),
    )
    db.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)",
        ("run-1", "thread-1", 1, "opencode", None, "completed", OLD.isoformat(), OLD.isoformat(), "{}", None),
    )
    db.commit()
    db.close()
    (userdata / "settings.json").write_text(
        json.dumps({"storageCleanup": {"worktreeAfterDays": 1}})
    )


if __name__ == "__main__":
    unittest.main()
