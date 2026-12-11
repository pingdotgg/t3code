import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const isExecutableFile = (fs: FileSystem.FileSystem, candidate: string): Effect.Effect<boolean> =>
  fs.stat(candidate).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );

export const resolveSbxBinary: Effect.Effect<
  string | null,
  never,
  FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const candidates: string[] = [];

  const envOverride = env.SBX_BIN?.trim();
  if (envOverride) candidates.push(envOverride);

  candidates.push(path.join(homeDir, ".local", "bin", "sbx"));
  candidates.push(path.join(homeDir, ".local", "bin", "sbxctl"));
  candidates.push(path.join(homeDir, ".sbx", "bin", "sbx"));
  candidates.push(path.join(homeDir, ".sbx", "bin", "sbxctl"));

  const pathEnv = env.PATH ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    candidates.push(path.join(trimmedDir, "sbx"));
    candidates.push(path.join(trimmedDir, "sbxctl"));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (yield* isExecutableFile(fs, candidate)) {
      return candidate;
    }
  }
  return null;
});
