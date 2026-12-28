// oxlint-disable effecttsgo/global-date -- standalone Node + Effect build script progress helper
// oxlint-disable effecttsgo/global-fetch -- standalone Node + Effect build script progress helper
import type { ProgressTaskState } from "@t3tools/contracts/progress";
import { parseTerminalProgressChunk } from "@t3tools/shared/progressReporter";
import * as Context from "effect/Context";

export interface BuildLaneUpdate {
  readonly label?: string;
  readonly detail?: string | null;
  readonly percent?: number | null;
  readonly state?: ProgressTaskState;
  readonly current?: number | null;
  readonly total?: number | null;
  readonly unit?: string | null;
  readonly etaSeconds?: number | null;
  readonly pid?: number | null;
  readonly immediate?: boolean;
}

export interface BuildLaneHandle {
  readonly laneId: string;
  readonly update: (patch: BuildLaneUpdate) => void;
  readonly ingestLogChunk: (chunk: string, pid?: number | null) => void;
}

export const ActiveBuildLane = Context.Reference<BuildLaneHandle | null>(
  "akcode/fork/ActiveBuildLane",
  { defaultValue: () => null },
);

const GRADLE_TASK_PATTERN = /^> Task (:[A-Za-z0-9:._-]+)/;
const CARGO_COMPILING_PATTERN = /^\s*(Compiling|Checking|Linking|Finished)\s+(.+)$/;
const MAKEPKG_STEP_PATTERN = /^==>\s+(.+)$/;

function parseBuildSpecificLine(line: string): { readonly detail: string } | null {
  const gradle = GRADLE_TASK_PATTERN.exec(line);
  if (gradle) {
    return { detail: `Gradle ${gradle[1]}`.slice(0, 120) };
  }
  const cargo = CARGO_COMPILING_PATTERN.exec(line);
  if (cargo) {
    return { detail: `${cargo[1]} ${cargo[2]}`.slice(0, 120) };
  }
  const makepkg = MAKEPKG_STEP_PATTERN.exec(line);
  if (makepkg) {
    return { detail: makepkg[1]!.trim().slice(0, 120) };
  }
  return null;
}

export interface BuildProgressReporterOptions {
  readonly id: string;
  readonly label: string;
  readonly groupId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly minIntervalMs?: number;
}

interface LaneState {
  readonly id: string;
  label: string;
  detail: string | null;
  percent: number | null;
  state: ProgressTaskState;
  current: number | null;
  total: number | null;
  unit: string | null;
  etaSeconds: number | null;
  pid: number | null;
  lastSentAt: number;
}

export class BuildProgressReporter {
  readonly id: string;
  readonly label: string;
  readonly groupId: string | null;
  private readonly url: string | null;
  private readonly token: string | null;
  private readonly threadId: string | null;
  private readonly terminalId: string | null;
  private readonly emitOsc: boolean;
  private readonly minIntervalMs: number;
  private readonly inService: boolean;
  private readonly lanes = new Map<string, LaneState>();
  private delivery: Promise<void> | undefined;
  private queuedBody: string | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private deadline: number | undefined;
  private warned = false;
  private retryFinal = false;
  private lastOscAt = 0;

  constructor(options: BuildProgressReporterOptions) {
    const env = options.env ?? process.env;
    this.inService = Boolean(env.INVOCATION_ID);
    this.id = options.id;
    this.label = options.label;
    this.groupId = options.groupId ?? null;
    this.url = env.T3CODE_PROGRESS_URL?.trim() || env.AKCODE_PROGRESS_URL?.trim() || null;
    this.token = env.T3CODE_PROGRESS_TOKEN?.trim() || env.AKCODE_PROGRESS_TOKEN?.trim() || null;
    this.threadId = env.T3CODE_THREAD_ID?.trim() || env.AKCODE_THREAD_ID?.trim() || null;
    this.terminalId = env.T3CODE_TERMINAL_ID?.trim() || env.AKCODE_TERMINAL_ID?.trim() || null;
    this.emitOsc =
      Boolean(process.stderr.isTTY) &&
      (env.AKCODE_PROGRESS === "1" || Boolean(this.url && this.token));
    this.minIntervalMs = options.minIntervalMs ?? 350;
  }

  get enabled(): boolean {
    return Boolean((this.url && this.token) || this.emitOsc);
  }

  registerLanes(
    initial: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly detail?: string | null;
      readonly state?: ProgressTaskState;
      readonly percent?: number | null;
    }>,
    expectedSeconds?: number,
  ): void {
    for (const item of initial) {
      this.lanes.set(item.id, {
        id: item.id,
        label: item.label,
        detail: item.detail ?? "Queued",
        percent: item.percent ?? 0,
        state: item.state ?? "paused",
        current: null,
        total: null,
        unit: null,
        etaSeconds: null,
        pid: null,
        lastSentAt: 0,
      });
    }
    if (this.url && this.token) {
      this.deadline = expectedSeconds ? Date.now() + expectedSeconds * 1000 : undefined;
      // Native compiles can stay silent longer than the server's ten-minute active TTL.
      // oxlint-disable-next-line effecttsgo/global-timers -- shared with the standalone Node pacman CLI, never keep its process alive
      this.heartbeat ??= setInterval(() => this.report(), 60_000).unref();
      this.report();
    } else if (this.inService && !this.emitOsc) {
      this.warn(
        "No progress context in this service. Launch it with scripts/fork/progress-service from the originating AK Code thread.",
      );
    }
    this.writeOsc(1, 0, this.label);
  }

  lane(laneId: string, label?: string): BuildLaneHandle {
    if (!this.lanes.has(laneId)) {
      this.lanes.set(laneId, {
        id: laneId,
        label: label ?? laneId,
        detail: null,
        percent: null,
        state: "indeterminate",
        current: null,
        total: null,
        unit: null,
        etaSeconds: null,
        pid: null,
        lastSentAt: 0,
      });
    }
    return {
      laneId,
      update: (patch) => this.updateLane(laneId, patch),
      ingestLogChunk: (chunk, pid) => this.ingestLogChunk(laneId, chunk, pid),
    };
  }

  updateLane(laneId: string, patch: BuildLaneUpdate): void {
    const existing = this.lanes.get(laneId) ?? {
      id: laneId,
      label: patch.label ?? laneId,
      detail: null,
      percent: null,
      state: "indeterminate" as ProgressTaskState,
      current: null,
      total: null,
      unit: null,
      etaSeconds: null,
      pid: null,
      lastSentAt: 0,
    };
    const prevState = existing.state;
    const prevPid = existing.pid;

    if (patch.label !== undefined) existing.label = patch.label;
    if (patch.detail !== undefined) existing.detail = patch.detail;
    if (patch.percent !== undefined) existing.percent = patch.percent;
    if (patch.state !== undefined) existing.state = patch.state;
    if (patch.current !== undefined) existing.current = patch.current;
    if (patch.total !== undefined) existing.total = patch.total;
    if (patch.unit !== undefined) existing.unit = patch.unit;
    if (patch.etaSeconds !== undefined) existing.etaSeconds = patch.etaSeconds;
    if (patch.pid !== undefined) existing.pid = patch.pid;
    this.lanes.set(laneId, existing);

    const now = Date.now();
    const importantChange =
      patch.immediate ||
      existing.state !== prevState ||
      existing.pid !== prevPid ||
      existing.state === "completed" ||
      existing.state === "error";
    if (!importantChange && now - existing.lastSentAt < this.minIntervalMs) {
      return;
    }
    existing.lastSentAt = now;

    this.report();
    this.emitRollupOsc(now);
  }

  ingestLogChunk(laneId: string, chunk: string, pid?: number | null): void {
    if (!this.enabled || !chunk) return;
    const parsed = parseTerminalProgressChunk(chunk);
    if (parsed && !parsed.clear) {
      const detail = parsed.detail ?? parsed.label;
      this.updateLane(laneId, {
        state: parsed.state === "completed" ? "normal" : parsed.state,
        ...(parsed.percent != null ? { percent: Math.min(99.9, parsed.percent) } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(parsed.current !== undefined ? { current: parsed.current } : {}),
        ...(parsed.total !== undefined ? { total: parsed.total } : {}),
        ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
        etaSeconds: null,
        ...(pid !== undefined ? { pid } : {}),
      });
      return;
    }
    const lines = chunk.split(/[\r\n]+/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const match = parseBuildSpecificLine(line);
      if (match) {
        this.updateLane(laneId, {
          state: "normal",
          detail: match.detail,
          ...(pid !== undefined ? { pid } : {}),
        });
        return;
      }
    }
  }

  async finish(state: "completed" | "error", detail?: string): Promise<void> {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (state === "completed") {
      for (const lane of this.lanes.values()) {
        lane.state = "completed";
        lane.percent = 100;
        lane.etaSeconds = 0;
      }
    }
    this.retryFinal = true;
    this.report(state, detail ?? (state === "completed" ? "Build complete" : "Build failed"));
    if (state === "completed") {
      this.writeOsc(0, 100, this.label);
    } else {
      this.writeOsc(2, 0, detail ?? this.label);
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.delivery;
  }

  private emitRollupOsc(now: number): void {
    if (!this.emitOsc || now - this.lastOscAt < 500) return;
    this.lastOscAt = now;
    const lanes = [...this.lanes.values()];
    if (lanes.length === 0) return;
    const hasError = lanes.some((lane) => lane.state === "error");
    const numeric = lanes.map((lane) => (lane.state === "completed" ? 100 : (lane.percent ?? 0)));
    const avg = Math.round(numeric.reduce((sum, n) => sum + n, 0) / numeric.length);
    const active = lanes.filter(
      (lane) => lane.state === "normal" || lane.state === "indeterminate",
    );
    const suffix =
      active.length > 0
        ? ` · ${active
            .map((lane) => lane.label)
            .slice(0, 2)
            .join(", ")}${active.length > 2 ? ` +${active.length - 2}` : ""}`
        : "";
    this.writeOsc(hasError ? 2 : 1, Math.min(99, avg), `${this.label}${suffix}`);
  }

  private writeOsc(code: 0 | 1 | 2 | 3 | 4, percent: number, label: string): void {
    if (!this.emitOsc) return;
    const safeLabel = label.replace(/[\u0007\u001b\r\n;]/g, " ").slice(0, 96);
    const seq =
      code === 0
        ? `\u001b]9;4;0;100;${safeLabel}\u0007`
        : `\u001b]9;4;${code};${Math.max(0, Math.min(100, Math.round(percent)))};${safeLabel}\u0007`;
    try {
      process.stderr.write(seq);
    } catch {
      // Ignore closed stderr pipes.
    }
  }

  private warn(message: string): void {
    if (this.warned) return;
    this.warned = true;
    process.stderr.write("[AK Code progress] " + message + "\n");
  }

  // A single in-flight request and one latest snapshot keep noisy subprocesses bounded.
  // A delayed registration cannot overwrite a later lane update. Each heartbeat repairs
  // missed requests, including the initial registration, without restarting the build.
  private report(state: ProgressTaskState = "normal", detail?: string): void {
    if (!this.url || !this.token) return;
    const remaining = this.deadline ? Math.ceil((this.deadline - Date.now()) / 1000) : 0;
    this.queuedBody = JSON.stringify({
      id: this.id,
      label: this.label,
      groupId: this.groupId,
      threadId: this.threadId,
      terminalId: this.terminalId,
      pid: process.pid,
      state,
      detail,
      percent: state === "completed" ? 100 : null,
      etaSeconds:
        state === "completed" ? 0 : state === "normal" && remaining > 0 ? remaining : null,
      lanes: [...this.lanes.values()].map(({ lastSentAt: _, ...lane }) => lane),
    });
    this.delivery ??= this.deliver(this.url, this.token);
  }

  private async deliver(url: string, token: string): Promise<void> {
    try {
      while (this.queuedBody !== undefined) {
        const body = this.queuedBody;
        this.queuedBody = undefined;
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + token,
            "x-akcode-progress-token": token,
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        }).catch(() => undefined);
        if (!response?.ok) {
          // No heartbeat follows the final snapshot. Give transient failures one bounded retry.
          if (this.retryFinal && !this.queuedBody && (!response || response.status >= 500)) {
            this.retryFinal = false;
            this.queuedBody = body;
          }
          this.warn(
            response
              ? "Progress endpoint returned HTTP " + response.status
              : "Could not reach the progress endpoint.",
          );
        }
        await response?.body?.cancel().catch(() => undefined);
      }
    } finally {
      this.delivery = undefined;
    }
  }
}

export function createBuildProgressReporter(
  options: BuildProgressReporterOptions,
): BuildProgressReporter {
  return new BuildProgressReporter(options);
}
