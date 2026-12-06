import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

const decodeLegacyName = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ forkEnvironmentName: Schema.optional(Schema.String) })),
);

/**
 * The fork named environments with `forkEnvironmentName` until upstream shipped `environmentName`.
 * Copies a set name across once; the settings write then drops the old key, so it never runs again.
 */
export const migrateForkEnvironmentName = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const raw = yield* (yield* FileSystem.FileSystem).readFileString(settingsPath);
  const legacy = (yield* decodeLegacyName(raw)).forkEnvironmentName?.trim() ?? "";
  if (legacy === "") return;
  const settings = yield* ServerSettings.ServerSettingsService;
  if ((yield* settings.getSettings).environmentName !== "") return;
  yield* settings.updateSettings({ environmentName: legacy });
  yield* Effect.logInfo("fork: moved forkEnvironmentName to environmentName");
}).pipe(Effect.ignore);
