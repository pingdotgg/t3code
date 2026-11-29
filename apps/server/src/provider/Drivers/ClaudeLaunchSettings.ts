import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { deepMerge } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { claudeLaunchArgParseOptions } from "./ClaudeSkills.ts";

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

const decodeSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

function settingsArguments(launchArgs: string): ReadonlyArray<string | null> {
  const tokens = tokenizeCliArgs(launchArgs);
  const values: Array<string | null> = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--settings=")) values.push(token.slice("--settings=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (token === "--settings") values.push(takesNext ? next : null);
    if (takesNext) index++;
  }
  return values;
}

/**
 * Compose launch settings in argument order, so a file can keep changing beneath explicit
 * overrides. File paths expand a leading ~ and otherwise resolve in the thread's cwd.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeLaunchSettings.read")(
  function* (input: {
    readonly settings: Pick<ClaudeSettings, "launchArgs"> | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    /** A machine probe runs outside the project that owns a relative settings file. */
    readonly skipMissingRelativeFiles?: boolean;
  }) {
    if (input.settings === undefined) return undefined;
    let merged: Record<string, unknown> | undefined;
    for (const value of settingsArguments(input.settings.launchArgs)) {
      const trimmed = value?.trim() ?? "";
      if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
      // Malformed inline JSON may contain secrets; never treat it as a path in an error message.
      if (trimmed.startsWith("{")) {
        const settings = yield* decodeSettings(trimmed).pipe(
          Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
        );
        merged = deepMerge(merged ?? {}, settings);
        continue;
      }
      const expanded = expandHomePath(trimmed, yield* HostProcess.HomeDirectory);
      const filePath = input.path.resolve(input.cwd ?? ".", expanded);
      const content = yield* input.fileSystem.readFileString(filePath).pipe(
        Effect.catchIf(
          (error) =>
            input.skipMissingRelativeFiles === true &&
            !input.path.isAbsolute(expanded) &&
            error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
      );
      if (content === undefined) continue;
      const settings = yield* decodeSettings(content).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
      );
      merged = deepMerge(merged ?? {}, settings);
    }
    return merged as ClaudeSdkSettings | undefined;
  },
);
