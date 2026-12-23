/**
 * TrogonAI instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-trogonai/settings
 */
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const TrogonAiSettings = makeProviderSettingsSchema(
  {
    // Off by default like Kiro and fx: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("trogonai-agent").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the trogonai-agent binary. Empty uses the one found on PATH.",
        providerSettingsForm: { placeholder: "trogonai-agent", clearWhenEmpty: "omit" },
      }),
    ),
    model: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Default model",
        description:
          "Model that Default runs, passed as `trogonai-agent acp --model`. Empty uses the harness's own default.",
        providerSettingsForm: {
          placeholder: "anthropic/claude-sonnet-5.5",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "model"],
  },
);
export type TrogonAiSettings = typeof TrogonAiSettings.Type;
