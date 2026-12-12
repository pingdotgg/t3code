import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

/** The home Pi resolves `~` against: the instance's HOME (USERPROFILE on Windows), else the host's. */
export function piHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
): string {
  return (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
}

const decodePiSessionDirSetting = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sessionDir: Schema.optional(Schema.String) })),
);

/** Where Pi stores session JSONL files for a provider environment, matching Pi's own lookup. */
export const resolvePiSessionsDir = Effect.fn("resolvePiSessionsDir")(function* (
  environment: NodeJS.ProcessEnv,
  home: string,
) {
  const path = yield* Path.Path;
  const sessionDir = environment.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (sessionDir) return path.resolve(expandHomePath(sessionDir, home));
  const agentDirEnv = environment.PI_CODING_AGENT_DIR?.trim();
  const agentDir = path.resolve(
    agentDirEnv ? expandHomePath(agentDirEnv, home) : path.join(home, ".pi", "agent"),
  );
  const settings = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const configured = Option.getOrUndefined(decodePiSessionDirSetting(settings))?.sessionDir;
  // A relative global sessionDir follows each launch's cwd, so only an absolute one names one folder.
  const settingsDir = configured ? expandHomePath(configured, home) : undefined;
  if (settingsDir !== undefined && path.isAbsolute(settingsDir)) return path.resolve(settingsDir);
  return path.join(agentDir, "sessions");
});
