import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { ModelCatalogSettingsFields } from "@t3tools/contracts/modelCatalog";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

const ReviewId = TrimmedString.check(Schema.isPattern(/^(?:[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127})?$/));

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    ...ModelCatalogSettingsFields,
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "ACP source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    requireExplicitToolApproval: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Always ask for tool approval",
        description:
          "Require a user response when this agent requests tool permission, including in full-access mode.",
        providerSettingsForm: { hidden: true },
      }),
    ),
    sandboxDecisionModel: ReviewId.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Sandbox decision model",
        description:
          "Decision model ID for a compatible local sandbox broker. Leave blank for its default.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    sandboxReviewModel: ReviewId.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Sandbox review LLM",
        description:
          "Review model ID for a compatible local sandbox broker. Leave blank for its default.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    sandboxReviewPolicy: ReviewId.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Sandbox rules",
        description:
          "Enter a policy ID registered with the local broker. Leave blank for its default.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [
      "source",
      "agentId",
      "commandPath",
      "sandboxDecisionModel",
      "sandboxReviewModel",
      "sandboxReviewPolicy",
      "authMethodId",
    ],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;
