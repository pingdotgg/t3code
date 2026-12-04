import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Matches systemd's TASKS_MAX fallback (src/basic/process-util.h).
const SYSTEMD_TASKS_MAX = 4_194_303;
const ROOT_CGROUP_SUFFIXES = ["/init.scope", "/system.slice", "/system"] as const;

function parsePositiveSafeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function stripRootCgroupSuffix(cgroupPath: string): string {
  for (const suffix of ROOT_CGROUP_SUFFIXES) {
    if (cgroupPath.endsWith(suffix)) {
      return cgroupPath.slice(0, -suffix.length);
    }
  }
  return cgroupPath;
}

function parseCgroupV2PidsMaxPath(proc1Cgroup: string | undefined, path: Path.Path): string {
  if (proc1Cgroup === undefined) return "/sys/fs/cgroup/pids.max";
  for (const line of proc1Cgroup.split("\n")) {
    const firstColon = line.indexOf(":");
    if (firstColon === -1) continue;
    const secondColon = line.indexOf(":", firstColon + 1);
    if (secondColon === -1) continue;
    if (line.slice(firstColon + 1, secondColon) === "") {
      const cgroupPath = stripRootCgroupSuffix(line.slice(secondColon + 1).trim());
      return path.join("/sys/fs/cgroup", cgroupPath, "pids.max");
    }
  }
  return "/sys/fs/cgroup/pids.max";
}

function parseTasksMaxPermyriad(property: string): number | undefined {
  const match = /^TasksMax=(\d+(?:\.\d{1,2})?)%$/.exec(property);
  if (match === null) return undefined;
  const percent = Number(match[1]);
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return undefined;
  return Math.round(percent * 100);
}

const readOptionalString = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));

const readSystemTasksMax = Effect.fn("ForkAgentScopeTasksMax.readSystemTasksMax")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const [threadsMaxRaw, pidMaxRaw, proc1Cgroup] = yield* Effect.all([
    readOptionalString(fileSystem, "/proc/sys/kernel/threads-max"),
    readOptionalString(fileSystem, "/proc/sys/kernel/pid_max"),
    readOptionalString(fileSystem, "/proc/1/cgroup"),
  ]);
  const cgroupPidsMaxRaw = yield* readOptionalString(
    fileSystem,
    parseCgroupV2PidsMaxPath(proc1Cgroup, path),
  );

  // Mirrors systemd's system_tasks_max(): min of threads-max, pid_max - 1, and root cgroup v2 pids.max.
  const threadsMax = parsePositiveSafeInt(threadsMaxRaw) ?? SYSTEMD_TASKS_MAX;
  const rawPidMax = parsePositiveSafeInt(pidMaxRaw);
  const pidMax = rawPidMax !== undefined ? rawPidMax - 1 : SYSTEMD_TASKS_MAX;
  const cgroupPidsMax = parsePositiveSafeInt(cgroupPidsMaxRaw) ?? SYSTEMD_TASKS_MAX;
  return Math.min(threadsMax, pidMax, cgroupPidsMax);
});

/**
 * Converts percentage TasksMax values to explicit integers and removes any stale
 * runtime 50-TasksMaxScale.conf drop-in (systemd v244-v259 writes ~10x too low).
 */
export const prepareAgentParentSliceProperties = Effect.fn(
  "ForkAgentScopeTasksMax.prepareProperties",
)(function* ({
  fileSystem,
  path,
  runtimeDir,
  slice,
  properties,
}: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runtimeDir: string;
  readonly slice: string;
  readonly properties: ReadonlyArray<string>;
}) {
  const staleDropInPath = path.join(
    runtimeDir,
    "systemd",
    "user.control",
    `${slice}.d`,
    "50-TasksMaxScale.conf",
  );
  yield* fileSystem.remove(staleDropInPath, { force: true }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not remove stale TasksMaxScale runtime drop-in", {
        path: staleDropInPath,
        error: String(error),
      }),
    ),
  );

  if (!properties.some((property) => parseTasksMaxPermyriad(property) !== undefined)) {
    return properties;
  }

  const systemMax = yield* readSystemTasksMax(fileSystem, path);
  return properties.map((property) => {
    const permyriad = parseTasksMaxPermyriad(property);
    if (permyriad === undefined) return property;
    const resolved = Number((BigInt(systemMax) * BigInt(permyriad)) / 10_000n);
    return `TasksMax=${Math.max(1, resolved)}`;
  });
});
