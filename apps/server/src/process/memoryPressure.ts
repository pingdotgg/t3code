import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const readForProcess = Effect.fn("MemoryPressure.readForProcess")(function* (pid: number) {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  const read = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const membership = yield* read(`/proc/${pid}/cgroup`);
  const cgroup = /^0::(\/.*)$/m.exec(membership)?.[1];
  const paths = ["/proc/pressure/memory"];
  if (cgroup !== undefined && !cgroup.split("/").includes("..")) {
    paths.push(`/sys/fs/cgroup${cgroup.replace(/\/$/, "")}/memory.pressure`);
  }
  const samples = yield* Effect.forEach(paths, read, { concurrency: "unbounded" });
  // PSI measures stalled tasks, including reclaim caused by an ancestor's memory.high.
  return samples.some((sample) =>
    [...sample.matchAll(/^(some|full) avg10=(\d+(?:\.\d+)?)\b/gm)].some(
      ([, kind, value]) => Number(value) >= (kind === "full" ? 10 : 25),
    ),
  );
});
