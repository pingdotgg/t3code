// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const WorkBuddySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codebuddy").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the CodeBuddy / WorkBuddy CLI executable (or Node.js executable when CLI entry path is set).",
        providerSettingsForm: { placeholder: "codebuddy", clearWhenEmpty: "omit" },
      }),
    ),
    cliEntryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CLI entry path",
        description:
          "Optional path to codebuddy-lite-wb.mjs (or similar JS entrypoint) when launching through Node.js.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config directory",
        description:
          "Optional WorkBuddy/CodeBuddy config directory (~/.workbuddy-ai or ~/.codebuddy) for models, sessions, and memory.",
        providerSettingsForm: { placeholder: "~/.workbuddy-ai", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to the WorkBuddy stream-json session.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "cliEntryPath", "homePath", "launchArgs"],
  },
);
export type WorkBuddySettings = typeof WorkBuddySettings.Type;
