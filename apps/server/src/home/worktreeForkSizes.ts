// @effect-diagnostics nodeBuiltinImport:off - a small file of measured sizes, kept across restarts.
// @effect-diagnostics globalDate:off - saves are spaced by wall-clock time.
/**
 * Sizes copies on a platform that bills each copy's whole size. Agents rarely repeat a command, so
 * memory starts at the least, which nearly every measured run fit, or what the command needed
 * lately; a copy killed for memory runs again at the most. A named size sets only the CPU.
 *
 * @module worktreeForkSizes
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import type { CopyFit, CopyUsage, SandboxSize } from "./worktreeForksConfig.ts";

const KEPT_FITS = 5;
const MAX_COMMANDS = 2000;
const SAVE_EVERY_MS = 30_000;
/** The kernel killed the command, which in a copy is almost always for memory. */
export const KILLED = 137;
/** Usage within this share of what a copy had may have wanted more than it had. */
const CRAMPED = 0.85;
/** Samples come every 5 seconds; one may miss a short command's peak entirely. */
const MIN_SAMPLES = 2;
const HEADROOM = 1.25;
const MEMORY_STEP_MIB = 1024;

/** `t3 fork-exec` commands that megpt's heavy-slot wraps: the work is what follows the wrapper. */
const HEAVY_SLOT = /^\S*sh -c '[^']*' heavy-slot \S+ \S+ /;

/**
 * What runs alike shares a key: variable assignments, directories, hashes and numbers are dropped,
 * so the same check in another worktree, at another commit, is the same command.
 */
export const commandKey = (command: string) =>
  command
    .replace(/\s+/g, " ")
    .trim()
    .replace(HEAVY_SLOT, "")
    .replace(/(^| )[A-Za-z_]\w*=('[^']*'|"[^"]*"|\S*)/g, "$1")
    .replace(/[^\s'"]*\/([^\s'"/]+)/g, "$1")
    .replace(/[0-9a-f]{7,}/g, "#")
    .replace(/\d+/g, "#")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 400);

const clamp = (fit: CopyFit, floor: CopyFit, ceiling: CopyFit): CopyFit => ({
  cpu: Math.min(ceiling.cpu, Math.max(floor.cpu, fit.cpu)),
  memoryMiB: Math.min(ceiling.memoryMiB, Math.max(floor.memoryMiB, fit.memoryMiB)),
});

/** The size a command that used `usage` should have next time. */
export const fitOf = (
  usage: CopyUsage,
  exitCode: number,
  floor: CopyFit,
  ceiling: CopyFit,
): CopyFit => {
  if (exitCode === KILLED) return ceiling;
  const memoryMiB =
    usage.peakMemoryMiB >= CRAMPED * usage.memoryMiB
      ? ceiling.memoryMiB
      : Math.ceil((usage.peakMemoryMiB * HEADROOM) / MEMORY_STEP_MIB) * MEMORY_STEP_MIB;
  const cpu =
    usage.peakCpu >= CRAMPED * usage.cpu ? usage.cpu * 2 : Math.ceil(usage.peakCpu * HEADROOM);
  return clamp({ cpu, memoryMiB }, floor, ceiling);
};

const Fit = Schema.Struct({ cpu: Schema.Number, memoryMiB: Schema.Number });
/** Each command's latest fits, least recently seen first. */
const Seen = Schema.Record(Schema.String, Schema.Array(Fit));
const decodeSeen = Schema.decodeUnknownSync(Schema.fromJsonString(Seen));
const encodeSeen = Schema.encodeSync(Schema.fromJsonString(Seen));

const read = (path: string): Map<string, ReadonlyArray<CopyFit>> => {
  try {
    return new Map(Object.entries(decodeSeen(NodeFS.readFileSync(path, "utf8"))));
  } catch {
    return new Map();
  }
};

export const makeCopySizes = (
  path: string,
  sizing: { readonly floor: CopyFit; readonly ceiling: CopyFit },
  now: () => number = Date.now,
) => {
  const seen = read(path);
  let savedAt = -Infinity;
  const save = () => {
    savedAt = now();
    try {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      const temporary = `${path}.tmp`;
      NodeFS.writeFileSync(temporary, encodeSeen(Object.fromEntries(seen)));
      NodeFS.renameSync(temporary, path);
    } catch {
      // Sizes are relearned from the next runs; losing the file only costs some copies' size.
    }
  };
  return {
    /**
     * The most memory the command needed lately, or the least. CPU is `asked`'s when `named` or the
     * command is unseen, else the most it needed lately.
     */
    sizeFor: (command: string, asked: SandboxSize, named = false): SandboxSize => {
      const fits = seen.get(commandKey(command)) ?? [];
      const fit = clamp(
        {
          cpu: named || fits.length === 0 ? asked.cpu : Math.max(...fits.map((each) => each.cpu)),
          memoryMiB:
            fits.length === 0
              ? sizing.floor.memoryMiB
              : Math.max(...fits.map((each) => each.memoryMiB)),
        },
        sizing.floor,
        sizing.ceiling,
      );
      return { ...fit, cpuRequest: fit.cpu, memoryRequestMiB: fit.memoryMiB };
    },
    /** `usage` null is a copy that ran out of time or was killed for memory: it may have been too small. */
    observe: (command: string, usage: CopyUsage | null, exitCode: number) => {
      if (usage !== null && usage.samples < MIN_SAMPLES && exitCode !== KILLED) return;
      const key = commandKey(command);
      const fit =
        usage === null ? sizing.ceiling : fitOf(usage, exitCode, sizing.floor, sizing.ceiling);
      const fits = [...(seen.get(key) ?? []), fit].slice(-KEPT_FITS);
      // Re-inserted, so the map's order stays least recently seen first.
      seen.delete(key);
      seen.set(key, fits);
      for (const oldest of seen.keys()) {
        if (seen.size <= MAX_COMMANDS) break;
        seen.delete(oldest);
      }
      if (now() - savedAt >= SAVE_EVERY_MS) save();
    },
  };
};

export type CopySizes = ReturnType<typeof makeCopySizes>;
