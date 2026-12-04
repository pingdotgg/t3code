import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DoubaoSettings = makeProviderSettingsSchema(
  {
    // Off by default like the other third-party providers: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("doubao").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the Doubao CLI executable (@bytedance/doubao-cli). Launched as `doubao acp serve`.",
        providerSettingsForm: { placeholder: "doubao", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type DoubaoSettings = typeof DoubaoSettings.Type;
