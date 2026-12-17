import { makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FixtureSettings = makeProviderSettingsSchema(
  {
    endpoint: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("fixture://reference")),
      Schema.annotateKey({ title: "Endpoint" }),
    ),
    model: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("fixture-model")),
      Schema.annotateKey({ title: "Model" }),
    ),
    note: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ title: "Account note" }),
    ),
  },
  { order: ["endpoint", "model", "note"] },
);
export type FixtureSettings = typeof FixtureSettings.Type;
