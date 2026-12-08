import {
  invalidProjectRuntimeIds,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  projectRuntimeExecPlaceholderProblem,
  projectRuntimePathMapProblems,
} from "@t3tools/shared/projectRuntimes";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decodeSettingsJson = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));

/** Fails on the first problem so the toast names one thing to fix. */
export const ensureProjectRuntimeWritesAllowed = Effect.fn(
  "projectRuntimeSettings.ensureWritesAllowed",
)(function* (patch: ServerSettingsPatch, settingsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const [runtimeId, runtime] of Object.entries(patch.runtimes ?? {})) {
    if (runtime === null) continue;
    const fail = (detail: string) =>
      Effect.fail(
        new ServerSettingsError({ settingsPath, operation: "write-runtime", runtimeId, detail }),
      );
    const execProblem = projectRuntimeExecPlaceholderProblem(runtime);
    if (execProblem !== undefined) return yield* fail(execProblem);
    if (runtime.pathMap === undefined) continue;
    const [problem] = projectRuntimePathMapProblems(runtime.displayName, runtime.pathMap);
    if (problem !== undefined) return yield* fail(problem);
    for (const { hostPath } of runtime.pathMap) {
      const exists = yield* fs.exists(hostPath).pipe(Effect.orElseSucceed(() => false));
      if (!exists) {
        return yield* fail(
          `${runtime.displayName}: path map host path "${hostPath}" does not exist on this machine. Create the folder or fix the entry.`,
        );
      }
    }
  }
});

export const warnAboutInvalidRuntimes = (rawSettings: string, settingsPath: string) => {
  const parsed = decodeSettingsJson(rawSettings);
  const runtimeIds = Exit.isSuccess(parsed) ? invalidProjectRuntimeIds(parsed.value) : [];
  return runtimeIds.length === 0
    ? Effect.void
    : Effect.logWarning("ignored invalid runtimes in settings.json", {
        path: settingsPath,
        runtimeIds,
      });
};
