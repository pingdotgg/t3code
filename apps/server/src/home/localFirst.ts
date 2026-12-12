// oxlint-disable effecttsgo/node-builtin-import -- pressure is read from /proc, os and sysctl.
/**
 * Local-first admission: whether a bun shim or `light` job runs on this host instead of in a copy.
 * A job stays local while pressure is under every ceiling and the per-minute budget has room. Linux
 * reports PSI, macOS gets an estimate, and other hosts count as busy.
 *
 * @module localFirst
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { LocalFirstSettings } from "./worktreeForksConfig.ts";

/** The `some avg10` share of the last ten seconds that tasks stalled on each resource, in percent. */
export interface Pressure {
  readonly cpu: number;
  readonly io: number;
  readonly memory: number;
}

/** Null when the host does not report pressure, which counts as busy. */
export type ReadPressure = Effect.Effect<Pressure | null>;

const BUDGET_WINDOW_MS = 60_000;

const avg10 = async (resource: keyof Pressure) => {
  const text = await NodeFSP.readFile(`/proc/pressure/${resource}`, "utf8");
  const value = /^some .*\bavg10=([\d.]+)/m.exec(text)?.[1];
  if (value === undefined) throw new Error(`No some avg10 in ${resource} pressure`);
  return Number(value);
};

const readLinuxPressure: ReadPressure = Effect.promise(() =>
  Promise.all([avg10("cpu"), avg10("io"), avg10("memory")]).then(
    ([cpu, io, memory]): Pressure | null => ({ cpu, io, memory }),
    () => null,
  ),
);

// macOS has no PSI. cpu approximates PSI's "some" share from the run queue: the part of the 1-minute
// load average that exceeds the cores, as a share of the load. io has no cheap macOS equivalent, so it reads 0.
const MEMORY_PRESSURE_BY_LEVEL: Readonly<Record<number, number>> = { 1: 0, 2: 50, 4: 100 };

/** Converts macOS readings to a Pressure; null when the memory pressure level is missing or unknown. */
export const macPressure = (
  load: number,
  cpus: number,
  memoryLevel: number | null,
): Pressure | null => {
  const memory = memoryLevel === null ? undefined : MEMORY_PRESSURE_BY_LEVEL[memoryLevel];
  if (memory === undefined) return null;
  return { cpu: load > 0 ? (Math.max(0, load - cpus) / load) * 100 : 0, io: 0, memory };
};

const readMemoryLevel = () =>
  new Promise<number | null>((resolve) => {
    NodeChildProcess.execFile(
      "/usr/sbin/sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level"],
      { timeout: 2_000 },
      (error, stdout) => resolve(error === null ? Number.parseInt(stdout, 10) || null : null),
    );
  });

const readMacPressure: ReadPressure = Effect.promise(async () =>
  macPressure(NodeOS.loadavg()[0]!, NodeOS.availableParallelism(), await readMemoryLevel()),
);

/** The reader for a platform. */
export const readPressureFor = (platform: NodeJS.Platform): ReadPressure =>
  platform === "darwin"
    ? readMacPressure
    : platform === "linux"
      ? readLinuxPressure
      : Effect.succeed(null);

export type Admission =
  | { readonly local: true; readonly pressure: Pressure }
  | { readonly local: false };

/** Decides each job in turn; the budget is the jobs it kept local within the last minute. */
export const makeLocalAdmission = (settings: LocalFirstSettings, read: ReadPressure) => {
  const kept: Array<number> = [];
  return Effect.gen(function* () {
    // Read first, so the budget is checked and spent with no wait between, and a burst of calls
    // cannot all pass it before PSI's ten-second average catches up.
    const pressure = yield* read;
    const now = yield* Clock.currentTimeMillis;
    while (kept.length > 0 && now - kept[0]! >= BUDGET_WINDOW_MS) kept.shift();
    if (
      pressure === null ||
      pressure.cpu >= settings.cpuBelow ||
      pressure.io >= settings.ioBelow ||
      pressure.memory >= settings.memoryBelow ||
      kept.length >= settings.maxPerMinute
    )
      return { local: false } satisfies Admission;
    kept.push(now);
    return { local: true, pressure } satisfies Admission;
  });
};
