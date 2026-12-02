/**
 * context-agent instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-context-agent/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ContextAgentSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    command: makeBinaryPathSetting("context-agent").pipe(
      Schema.annotateKey({
        title: "Command",
        description:
          "Path to the context-agent executable. It serves both the app and the ACP bridge (`<command> acp`).",
        providerSettingsForm: { placeholder: "context-agent", clearWhenEmpty: "omit" },
      }),
    ),
    appUrl: Schema.NonEmptyString.pipe(
      Schema.withDecodingDefault(Effect.succeed("http://127.0.0.1:5173")),
      Schema.annotateKey({
        title: "App URL",
        description: "Where the context-agent app's HTTP API answers.",
        providerSettingsForm: { placeholder: "http://127.0.0.1:5173", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["command", "appUrl"],
  },
);
export type ContextAgentSettings = typeof ContextAgentSettings.Type;
