import {
  CustomModelSetting,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const GitHubCopilotSettings = makeProviderSettingsSchema(
  {
    // Off by default: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("copilot").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the GitHub Copilot CLI binary.",
        providerSettingsForm: { placeholder: "copilot", clearWhenEmpty: "omit" },
      }),
    ),
    deferMcpTools: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Load MCP tools on demand",
        description:
          "Copilot looks up tools from your MCP servers when it needs them instead of loading every definition into each request. Turn off only if Copilot stops finding those tools.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    freeThreadTitles: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Free thread titles",
        description:
          "When Copilot writes thread titles, ask one of its free utility models first. Your selected model is used when the free model fails or is too slow.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    freeThreadTitleTimeout: TrimmedString.check(
      Schema.isPattern(/^(?:|[1-9]\d?|1[01]\d|120)$/),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Free title time limit",
        description:
          "Seconds to wait for the free model before asking your selected model, 1 to 120. Leave empty for 30.",
        providerSettingsForm: { placeholder: "30", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "deferMcpTools", "freeThreadTitles", "freeThreadTitleTimeout"],
  },
);
export type GitHubCopilotSettings = typeof GitHubCopilotSettings.Type;
