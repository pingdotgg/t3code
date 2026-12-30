import type {
  ProgressLaneSnapshot,
  ProgressResourceUsage,
  ProgressTaskSnapshot,
} from "@t3tools/contracts/progress";
import { formatBytes } from "./formatBytes.ts";

export type ParsedProgressState = "normal" | "indeterminate" | "error" | "paused" | "completed";

export interface ParsedProgressSignal {
  readonly source: "osc" | "terminal";
  readonly state: ParsedProgressState;
  readonly percent: number | null;
  readonly label?: string;
  readonly detail?: string;
  readonly current?: number;
  readonly total?: number;
  readonly unit?: string;
  readonly etaSeconds?: number | null;
  readonly clear?: boolean;
}

// Strip CSI/SGR color codes while preserving OSC 9;4 sequences when scanning plain lines.
const ANSI_CSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const OSC_9_4_PATTERN =
  /\u001b\]9;4;(\d)(?:;(\d{1,3}))?(?:;([^\u0007\u001b]*))?(?:\u0007|\u001b\\)/g;
const NINJA_PERCENT_PATTERN = /\[\s*(\d{1,3})%\s+(\d+)\/(\d+)\]\s*(.+)/;
const NINJA_STEP_PATTERN = /^\s*\[\s*(\d+)\/(\d+)\]\s+(.+)/;
const GIT_PROGRESS_PATTERN =
  /(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Updating files):\s+(\d{1,3})%\s*\((\d+)\/(\d+)\)/i;
const WGET_PROGRESS_PATTERN =
  /(\d{1,3})%\[[=>\s-]+\]\s+([\d.,]+[KMGTP]?)(?:\s+([\d.,]+[KMGTP]?B\/s))?(?:.*?\beta\s+([0-9dhms:]+(?:\s+[0-9dhms]+)*))?/i;
const RSYNC_PROGRESS_PATTERN = /(\d{1,3})%\s+([\d.,]+[kMGT]?B\/s)\s+(\d+:\d+:\d+)/;
const CURL_HASH_PATTERN = /#{2,}\s+(\d{1,3}(?:\.\d)?)%/;
const GENERIC_ETA_PATTERN =
  /(?:^|\s)([A-Za-z0-9_./ -]{2,48}?)\s*[:|-]?\s+(\d{1,3}(?:\.\d)?)%\s+.*?(?:\beta\b|ETA)\s*[:=]?\s*([0-9dhms:]+)/i;

export function parseDurationTokenToSeconds(token: string): number | null {
  const trimmed = token.trim().toLowerCase();
  if (!trimmed || trimmed === "--:--:--" || trimmed === "unknown") return null;
  if (/^\d+:\d{2}:\d{2}$/.test(trimmed)) {
    const [h, m, s] = trimmed.split(":").map(Number);
    return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
  }
  if (/^\d+:\d{2}$/.test(trimmed)) {
    const [m, s] = trimmed.split(":").map(Number);
    return (m ?? 0) * 60 + (s ?? 0);
  }
  let total = 0;
  let matched = false;
  for (const m of trimmed.matchAll(/(\d+)\s*([dhms])/g)) {
    const n = Number(m[1]);
    const unit = m[2];
    if (!Number.isFinite(n)) continue;
    matched = true;
    if (unit === "d") total += n * 86400;
    else if (unit === "h") total += n * 3600;
    else if (unit === "m") total += n * 60;
    else if (unit === "s") total += n;
  }
  return matched ? total : null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function parseTerminalProgressChunk(chunk: string): ParsedProgressSignal | null {
  if (!chunk || chunk.length === 0) return null;

  // 1. Standard OSC 9;4 (emitted by akcode-progress, Cargo, Ghostty/ConEmu-compatible CLIs).
  let lastOsc: ParsedProgressSignal | null = null;
  for (const match of chunk.matchAll(OSC_9_4_PATTERN)) {
    const stateCode = Number(match[1]);
    const rawPct = match[2] !== undefined ? Number(match[2]) : null;
    const label = match[3]?.trim() || undefined;
    if (stateCode === 0) {
      lastOsc = {
        source: "osc",
        state: "completed",
        percent: 100,
        ...(label ? { label } : {}),
        clear: true,
      };
    } else if (stateCode === 1) {
      lastOsc = {
        source: "osc",
        state: rawPct !== null && rawPct >= 100 ? "completed" : "normal",
        percent: rawPct !== null && Number.isFinite(rawPct) ? clampPercent(rawPct) : null,
        ...(label ? { label } : {}),
      };
    } else if (stateCode === 2) {
      lastOsc = {
        source: "osc",
        state: "error",
        percent: rawPct !== null && Number.isFinite(rawPct) ? clampPercent(rawPct) : null,
        ...(label ? { label } : {}),
      };
    } else if (stateCode === 3) {
      lastOsc = {
        source: "osc",
        state: "indeterminate",
        percent: null,
        ...(label ? { label } : {}),
      };
    } else if (stateCode === 4) {
      lastOsc = {
        source: "osc",
        state: "paused",
        percent: rawPct !== null && Number.isFinite(rawPct) ? clampPercent(rawPct) : null,
        ...(label ? { label } : {}),
      };
    }
  }
  if (lastOsc) return lastOsc;

  // Fast exit if the chunk has no digits and no percent signs.
  if (!/[0-9]/.test(chunk)) return null;

  const clean = chunk.replace(ANSI_CSI_PATTERN, "");
  const lines = clean.split(/[\r\n]+/);
  let best: ParsedProgressSignal | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.length > 400) continue;

    const ninjaPct = NINJA_PERCENT_PATTERN.exec(line);
    if (ninjaPct) {
      const current = Number(ninjaPct[2]);
      const total = Number(ninjaPct[3]);
      if (total > 0 && current <= total) {
        best = {
          source: "terminal",
          state: current >= total ? "completed" : "normal",
          percent: current >= total ? 100 : Math.min(99.9, clampPercent((current / total) * 100)),
          label: "Build",
          detail: ninjaPct[4]!.trim().slice(0, 120),
          current,
          total,
          unit: "targets",
        };
        continue;
      }
    }

    const ninjaStep = NINJA_STEP_PATTERN.exec(line);
    if (ninjaStep) {
      const current = Number(ninjaStep[1]);
      const total = Number(ninjaStep[2]);
      if (total >= 2 && current <= total) {
        best = {
          source: "terminal",
          state: current >= total ? "completed" : "normal",
          percent: current >= total ? 100 : Math.min(99.9, clampPercent((current / total) * 100)),
          label: "Build",
          detail: ninjaStep[3]!.trim().slice(0, 120),
          current,
          total,
          unit: "steps",
        };
        continue;
      }
    }

    const gitMatch = GIT_PROGRESS_PATTERN.exec(line);
    if (gitMatch) {
      const phase = gitMatch[1]!;
      const pct = Number(gitMatch[2]);
      const current = Number(gitMatch[3]);
      const total = Number(gitMatch[4]);
      best = {
        source: "terminal",
        state: pct >= 100 ? "completed" : "normal",
        percent: clampPercent(pct),
        label: `git ${phase.toLowerCase()}`,
        current,
        total,
        unit: "objects",
      };
      continue;
    }

    const rsyncMatch = RSYNC_PROGRESS_PATTERN.exec(line);
    if (rsyncMatch) {
      const pct = Number(rsyncMatch[1]);
      const speed = rsyncMatch[2]!;
      const etaSeconds = parseDurationTokenToSeconds(rsyncMatch[3]!);
      best = {
        source: "terminal",
        state: pct >= 100 ? "completed" : "normal",
        percent: clampPercent(pct),
        label: "rsync",
        detail: speed,
        etaSeconds,
      };
      continue;
    }

    const wgetMatch = WGET_PROGRESS_PATTERN.exec(line);
    if (wgetMatch) {
      const pct = Number(wgetMatch[1]);
      const etaSeconds = wgetMatch[4] ? parseDurationTokenToSeconds(wgetMatch[4]) : null;
      best = {
        source: "terminal",
        state: pct >= 100 ? "completed" : "normal",
        percent: clampPercent(pct),
        label: "wget",
        detail: wgetMatch[3] ? `${wgetMatch[2]} · ${wgetMatch[3]}` : wgetMatch[2]!,
        etaSeconds,
      };
      continue;
    }

    const curlHash = CURL_HASH_PATTERN.exec(line);
    if (curlHash) {
      const pct = Number(curlHash[1]);
      best = {
        source: "terminal",
        state: pct >= 100 ? "completed" : "normal",
        percent: clampPercent(pct),
        label: "curl",
      };
      continue;
    }

    const generic = GENERIC_ETA_PATTERN.exec(line);
    if (generic) {
      const pct = Number(generic[2]);
      if (pct >= 0 && pct <= 100) {
        best = {
          source: "terminal",
          state: pct >= 100 ? "completed" : "normal",
          percent: clampPercent(pct),
          label: generic[1]!.trim(),
          etaSeconds: parseDurationTokenToSeconds(generic[3]!),
        };
      }
    }
  }

  return best;
}

export interface EwmaRateState {
  readonly ratePerSecond: number | null;
  readonly lastPercent: number;
  readonly lastTimestampMs: number;
}

export function updateEwmaEta(
  prev: EwmaRateState | null,
  percent: number,
  nowMs: number,
  alpha = 0.25,
): { readonly next: EwmaRateState; readonly etaSeconds: number | null } {
  if (percent >= 100) {
    return {
      next: {
        ratePerSecond: prev?.ratePerSecond ?? null,
        lastPercent: 100,
        lastTimestampMs: nowMs,
      },
      etaSeconds: 0,
    };
  }
  if (!prev || nowMs <= prev.lastTimestampMs || percent < prev.lastPercent) {
    return {
      next: { ratePerSecond: null, lastPercent: percent, lastTimestampMs: nowMs },
      etaSeconds: null,
    };
  }
  const dtSec = (nowMs - prev.lastTimestampMs) / 1000;
  const dPct = percent - prev.lastPercent;
  if (dtSec < 0.25 || dPct <= 0) {
    const rate = prev.ratePerSecond;
    return {
      next: prev,
      etaSeconds: rate && rate > 0 ? Math.max(1, Math.round((100 - percent) / rate)) : null,
    };
  }
  const instantRate = dPct / dtSec;
  const smoothed =
    prev.ratePerSecond === null
      ? instantRate
      : alpha * instantRate + (1 - alpha) * prev.ratePerSecond;
  const etaSeconds = smoothed > 0.0001 ? Math.max(1, Math.round((100 - percent) / smoothed)) : null;
  return {
    next: { ratePerSecond: smoothed, lastPercent: percent, lastTimestampMs: nowMs },
    etaSeconds,
  };
}

export function formatProgressEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  const whole = Math.round(seconds);
  if (whole === 0) return "done";
  if (whole < 60) return `${whole}s`;
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function upsertProgressLane(
  lanes: readonly ProgressLaneSnapshot[],
  lane: ProgressLaneSnapshot,
) {
  const index = lanes.findIndex((item) => item.id === lane.id);
  return index === -1 ? [...lanes, lane] : lanes.with(index, lane);
}

export function aggregateProgressResources(
  rows: readonly (ProgressResourceUsage | null | undefined)[],
) {
  const result: { -readonly [K in keyof ProgressResourceUsage]: ProgressResourceUsage[K] } = {};
  for (const row of rows) {
    if (!row) continue;
    for (const key of [
      "cpuPercent",
      "memoryBytes",
      "peakMemoryBytes",
      "diskReadBytesPerSec",
      "diskWriteBytesPerSec",
      "gpuPercent",
      "gpuMemoryBytes",
      "processCount",
      "threadCount",
    ] as const) {
      const value = row[key];
      if (value != null) result[key] = (result[key] ?? 0) + value;
    }
    if (row.sampledAt && row.sampledAt > (result.sampledAt ?? "")) result.sampledAt = row.sampledAt;
  }
  return Object.keys(result).length ? result : null;
}

export function summarizeProgress(rows: readonly ProgressLaneSnapshot[], weighted = true) {
  const useTotals = weighted && rows.every((row) => (row.total ?? 0) > 0);
  const allComplete = rows.length > 0 && rows.every((row) => row.state === "completed");
  let sum = 0;
  let weights = 0;
  let hasDeterminate = false;
  let etaSeconds: number | null = null;
  const active = rows.filter((row) => row.state !== "completed");
  for (const row of rows) {
    const percent = row.state === "completed" ? 100 : row.percent;
    if (percent == null) continue;
    hasDeterminate = true;
    const weight = useTotals ? row.total! : 1;
    sum += percent * weight;
    weights += weight;
  }
  const resourcesByPid = new Set<number>();
  const usage = aggregateProgressResources(
    active.map((row) => {
      if (row.pid && row.resources) {
        if (resourcesByPid.has(row.pid)) return null;
        resourcesByPid.add(row.pid);
      }
      return row.resources;
    }),
  );
  if (usage?.cpuPercent != null) usage.cpuPercent = Math.min(100, usage.cpuPercent);
  for (const row of active) {
    if (row.state === "paused" || row.state === "error" || !row.etaSeconds) {
      etaSeconds = null;
      break;
    }
    etaSeconds = Math.max(etaSeconds ?? 0, row.etaSeconds);
  }
  const rawPercent = hasDeterminate && weights > 0 ? clampPercent(sum / weights) : null;
  const percent = allComplete ? 100 : rawPercent == null ? null : Math.min(99.9, rawPercent);
  return {
    percent,
    etaSeconds,
    resources: usage,
  };
}

export function isProgressComplete(task: ProgressTaskSnapshot) {
  if (task.lanes.length > 0) {
    return task.lanes.every((lane) => lane.state === "completed");
  }
  return task.state === "completed";
}

export function rollupProgressTask(task: ProgressTaskSnapshot): ProgressTaskSnapshot {
  if (!task.lanes.length) return task;
  const summary = summarizeProgress(task.lanes);
  const done = isProgressComplete(task);
  const hasError = task.lanes.some((lane) => lane.state === "error");
  const allPausedOrDone =
    !done && task.lanes.every((lane) => lane.state === "paused" || lane.state === "completed");
  const explicitPercent = task.percent == null ? null : done ? 100 : Math.min(99.9, task.percent);
  const percent = done ? 100 : (explicitPercent ?? summary.percent);
  const state: ProgressTaskSnapshot["state"] = done
    ? "completed"
    : hasError || task.state === "error"
      ? "error"
      : allPausedOrDone || task.state === "paused"
        ? "paused"
        : percent !== null
          ? "normal"
          : "indeterminate";
  return {
    ...task,
    state,
    percent,
    etaSeconds: done ? 0 : (task.etaSeconds ?? summary.etaSeconds),
    resources: task.resources ?? summary.resources,
  };
}

export function formatProgressCpu(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? "" : `${Math.round(clampPercent(value))}%`;
}

export function formatProgressDisk(usage: ProgressResourceUsage | null | undefined) {
  if (usage?.diskReadBytesPerSec == null && usage?.diskWriteBytesPerSec == null) return "";
  return `${formatBytes(Math.round((usage.diskReadBytesPerSec ?? 0) + (usage.diskWriteBytesPerSec ?? 0)))}/s`;
}

export function formatProgressRate(rate: number | null | undefined, unit?: string | null) {
  if (rate == null) return "";
  if (unit === "bytes" || unit === "bytes/s" || unit === "B" || unit === "B/s") {
    if (rate >= 1024 ** 2 && rate < 1024 ** 3)
      return `${Math.round((rate * 10) / 1024 ** 2) / 10} MB/s`;
    return `${formatBytes(Math.round(rate))}/s`;
  }
  return `${Math.round(rate * 10) / 10}${unit ? " " + unit : ""}${unit?.endsWith("/s") ? "" : "/s"}`;
}
