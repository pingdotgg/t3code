from __future__ import annotations

import fcntl
import json
import os
import subprocess
import urllib.request
from datetime import datetime
from pathlib import Path

from .config import Config
from .model import Report, human_bytes, iso, utcnow
from .storage import evaluate


class LockBusy(RuntimeError):
    pass


class FileLock:
    """Advisory exclusive lock shared by every cleanup entry point."""

    def __init__(self, path: Path, blocking: bool = False) -> None:
        self.path = path
        self.blocking = blocking
        self.handle = None

    def __enter__(self) -> FileLock:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = self.path.open("a+")
        flags = fcntl.LOCK_EX | (0 if self.blocking else fcntl.LOCK_NB)
        try:
            fcntl.flock(self.handle.fileno(), flags)
        except BlockingIOError as exc:
            self.handle.close()
            self.handle = None
            raise LockBusy(f"another cleanup holds {self.path}") from exc
        self.handle.seek(0)
        self.handle.truncate()
        self.handle.write(f"{os.getpid()} {iso(utcnow())}\n")
        self.handle.flush()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if self.handle is not None:
            try:
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
            finally:
                self.handle.close()
                self.handle = None


def append_journal(state_dir: Path, record: dict) -> None:
    path = state_dir / "actions.ndjson"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        handle.write(json.dumps({"at": iso(utcnow()), **record}, sort_keys=True) + "\n")


def journal_decisions(config: Config, report: Report) -> None:
    for decision in report.decisions:
        stopped = bool(decision.metadata.get("stopped"))
        if decision.outcome in {"removed", "failed"} or stopped:
            # One unwritable journal line must not discard the remaining
            # outcomes or stop the report from being written.
            try:
                append_journal(
                    config.state_path,
                    {
                        "mode": report.mode,
                        "dryRun": report.dry_run,
                        "kind": decision.kind,
                        "name": decision.name,
                        "action": decision.action,
                        "outcome": decision.outcome,
                        "reason": decision.reason,
                        "bytes": decision.bytes,
                        "taskId": decision.task_id or None,
                        "error": decision.error or None,
                        "stopped": stopped,
                    },
                )
            except OSError as exc:
                report.errors.append(
                    f"could not append action journal entry for {decision.kind} "
                    f"{decision.name}: {exc}"
                )


def write_report(config: Config, report: Report) -> Path:
    state = config.state_path
    reports = state / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    stamp = report.started_at.strftime("%Y%m%dT%H%M%SZ")
    path = reports / f"{stamp}-{report.mode}.json"
    payload = report.to_json()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(payload + "\n")
    os.replace(tmp, path)
    latest = state / "latest.json"
    tmp_latest = state / "latest.json.tmp"
    tmp_latest.write_text(payload + "\n")
    os.replace(tmp_latest, latest)
    history = state / "history.ndjson"
    with history.open("a") as handle:
        handle.write(
            json.dumps(
                {
                    "at": iso(report.finished_at),
                    "mode": report.mode,
                    "dryRun": report.dry_run,
                    "usedPercent": report.storage_after.used_percent if report.storage_after else None,
                    "reclaimedBytes": report.reclaimed_bytes,
                    "counts": report.counts,
                },
                sort_keys=True,
            )
            + "\n"
        )
    _prune_reports(reports, keep=200)
    return path


def _prune_reports(reports: Path, keep: int) -> None:
    try:
        files = sorted(reports.glob("*.json"))
    except OSError:
        return
    for path in files[:-keep]:
        try:
            path.unlink()
        except OSError:
            pass


def send_alert(config: Config, report: Report) -> list[str]:
    observed = report.storage_after
    if observed is None:
        return []
    level = evaluate(config, observed).level
    if level not in {"warning", "critical", "aggressive"}:
        return []
    if not config.alerts.webhook_url and not config.alerts.command:
        return []
    stamp = config.state_path / "last-alert"
    cooldown = config.alerts.critical_cooldown_minutes
    if cooldown > 0:
        try:
            last = datetime.fromisoformat(stamp.read_text(encoding="utf-8").strip().replace("Z", "+00:00"))
            if last.tzinfo is None:
                # A naive timestamp cannot be compared with aware UTC; treat it
                # as invalid and continue alerting instead of raising.
                raise ValueError("cooldown timestamp has no timezone offset")
            if (utcnow() - last).total_seconds() < cooldown * 60:
                return []
        except (OSError, ValueError):
            pass
    errors: list[str] = []
    summary = (
        f"T3 Code storage {observed.used_percent}% ({level}): "
        f"reclaimed {human_bytes(report.reclaimed_bytes)}, "
        f"removed {report.counts.get('removed', 0)}, kept {report.counts.get('kept', 0)}, "
        f"failed {report.counts.get('failed', 0)}"
    )
    if config.alerts.webhook_url:
        body = json.dumps(
            {
                "text": summary,
                "report": report.to_dict(),
            }
        ).encode()
        try:
            request = urllib.request.Request(
                config.alerts.webhook_url,
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                if response.status >= 400:
                    errors.append(f"webhook returned HTTP {response.status}")
        except Exception as exc:  # noqa: BLE001 - reporting must not break cleanup
            errors.append(f"webhook failed: {exc}")
    if config.alerts.command:
        try:
            proc = subprocess.run(
                config.alerts.command,
                shell=True,
                input=summary + "\n",
                text=True,
                capture_output=True,
                timeout=30,
            )
            if proc.returncode != 0:
                errors.append(f"alert command exited {proc.returncode}: {proc.stderr.strip()[:500]}")
        except Exception as exc:  # noqa: BLE001
            errors.append(f"alert command failed: {exc}")
    if not errors:
        try:
            config.state_path.mkdir(parents=True, exist_ok=True)
            stamp.write_text((iso(utcnow()) or "") + "\n")
        except OSError:
            pass
    return errors


def format_summary(report: Report) -> str:
    before = report.storage_before.used_percent if report.storage_before else None
    after = report.storage_after.used_percent if report.storage_after else None
    status = "dry-run" if report.dry_run else "apply"
    if report.mode == "automatic" and "automatic cleanup disabled by storage.auto_cleanup" in report.notes:
        status = "report-only"
    lines = [
        f"T3 resource lifecycle: {report.mode} ({status})",
        f"threshold: {report.threshold.get('level', 'none')} - {report.threshold.get('reason', '')}",
        f"storage: {before}% -> {after}% ({human_bytes(report.reclaimed_bytes)} reclaimed)",
        f"actions: removed={report.counts.get('removed', 0)} planned={report.counts.get('planned', 0)} "
        f"kept={report.counts.get('kept', 0)} failed={report.counts.get('failed', 0)}",
    ]
    for decision in report.decisions:
        stopped = decision.metadata.get("stopped") is True
        if decision.outcome in {"removed", "planned", "failed"} or decision.metadata.get("reportOnly") or stopped:
            suffix = f" [{human_bytes(decision.bytes)}]" if decision.bytes else ""
            if stopped and decision.outcome != "removed":
                suffix += " [stopped, not removed]"
            lines.append(f"  {decision.outcome:7} {decision.kind:12} {decision.name}: {decision.reason}{suffix}")
            if decision.error:
                lines.append(f"          error: {decision.error}")
    for label, entries in (("notes", report.notes), ("warnings", report.warnings)):
        if entries:
            lines.append(f"{label}:")
            lines.extend(f"  - {entry}" for entry in entries)
    if report.errors:
        lines.append("errors:")
        lines.extend(f"  - {error}" for error in report.errors)
    return "\n".join(lines)
