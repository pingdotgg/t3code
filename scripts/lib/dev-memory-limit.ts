/** Stops a dev server whose process tree outgrows a memory limit, so a leak cannot fill RAM and swap. */

import * as NodeOS from "node:os";

import { AGENT_SLICE } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const GiB = 1024 ** 3;

/** Half of RAM, at most 16 GiB. A fresh bundled-dev server uses about 7 GiB. */
export const defaultDevMemoryLimitBytes = (totalBytes = NodeOS.totalmem()) =>
  Math.min(16 * GiB, Math.floor(totalBytes / 2));

export class DevRunnerMemoryLimitError extends Schema.TaggedError<DevRunnerMemoryLimitError>()(
  "DevRunnerMemoryLimitError",
  { usedBytes: Schema.Number, limitBytes: Schema.Number },
) {
  override get message(): string {
    const gib = (bytes: number) => (bytes / GiB).toFixed(1);
    return `The dev server used ${gib(this.usedBytes)} GiB of RAM and swap, over its ${gib(this.limitBytes)} GiB limit, so it was stopped. Start it again, or set --memory-limit-gb (T3CODE_DEV_MEMORY_LIMIT_GB; 0 turns the limit off).`;
  }
}

/** `comm` can hold spaces and parentheses, so fields are read after its last `)`. */
export function parseProcStatParentPid(stat: string): number | undefined {
  const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  return Number.isInteger(ppid) ? ppid : undefined;
}

/** Leaves out file-backed pages: the kernel can drop them, and every Electron process repeats them. */
export function parseProcStatusBytes(status: string): number {
  const kib = (field: string) =>
    Number(new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0);
  return (kib("RssAnon") + kib("RssShmem") + kib("VmSwap")) * 1024;
}

const readProcessTreeBytes = Effect.fn("DevRunner.readProcessTreeBytes")(function* (
  rootPid: number,
) {
  const fs = yield* FileSystem.FileSystem;
  // Processes exit between listing and reading, so each read may fail.
  const read = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const entries = yield* fs.readDirectory("/proc").pipe(Effect.orElseSucceed(() => []));
  const children = new Map<number, number[]>();
  // A PID reused during the scan can make the root its own descendant, which would loop.
  for (const pid of entries.filter((entry) => /^\d+$/.test(entry) && Number(entry) !== rootPid)) {
    const ppid = parseProcStatParentPid(yield* read(`/proc/${pid}/stat`));
    if (ppid === undefined) continue;
    const siblings = children.get(ppid);
    if (siblings) siblings.push(Number(pid));
    else children.set(ppid, [Number(pid)]);
  }
  // An agent can run this dev server, so its own scope still counts.
  const ownCgroup = (yield* read(`/proc/${rootPid}/cgroup`)).trim();
  // systemd can refuse the slice's limit, and then only this one covers agents.
  const hasOwnLimit = Effect.fnUntraced(function* (cgroup: string) {
    const end = cgroup.indexOf(`/${AGENT_SLICE}/`);
    if (end === -1 || cgroup.startsWith(ownCgroup)) return false;
    const slice = `${cgroup.slice(0, end)}/${AGENT_SLICE}`.replace(/^0::/, "/sys/fs/cgroup");
    return /^\d+$/.test((yield* read(`${slice}/memory.max`)).trim());
  });
  let bytes = 0;
  const pending = [rootPid];
  for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
    const cgroup = (yield* read(`/proc/${pid}/cgroup`)).trim();
    // Skips the whole subtree: browsers that agents start move to a scope outside the slice.
    if (yield* hasOwnLimit(cgroup)) continue;
    bytes += parseProcStatusBytes(yield* read(`/proc/${pid}/status`));
    pending.push(...(children.get(pid) ?? []));
  }
  return bytes;
});

/**
 * Samples this process and its descendants every 30 seconds and fails once
 * they hold more than `limitBytes` of RAM plus swap. Agents the server starts
 * do not count while their slice has its own limit. Linux only; elsewhere it
 * never completes.
 */
export const enforceDevMemoryLimit = Effect.fn("DevRunner.enforceDevMemoryLimit")(function* (
  limitBytes: number,
) {
  if ((yield* HostProcess.Platform) !== "linux" || limitBytes <= 0) return yield* Effect.never;
  while (true) {
    yield* Effect.sleep("30 seconds");
    const usedBytes = yield* readProcessTreeBytes(process.pid);
    if (usedBytes > limitBytes) {
      return yield* new DevRunnerMemoryLimitError({ usedBytes, limitBytes });
    }
  }
});
