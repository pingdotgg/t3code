/**
 * IBM Bob instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-bob/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BobSettings = makeProviderSettingsSchema(
  {
    // Off by default like Kiro: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("bob").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Bob Shell binary.",
        providerSettingsForm: { placeholder: "bob", clearWhenEmpty: "omit" },
      }),
    ),
    // Bob picks its model per mode, so there is nothing to add here.
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type BobSettings = typeof BobSettings.Type;
