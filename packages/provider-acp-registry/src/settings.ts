import { CustomModelSetting, TrimmedString, makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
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
    order: ["source", "agentId", "commandPath", "authMethodId"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;

const WORKBUDDY_COMMAND_PATTERN =
  /(?:^|[\\/])(?:codebuddy|codebuddy-code|workbuddy|cbc)(?:\.(?:cmd|bat|exe))?$/i;
const WORKBUDDY_PACKAGE_PATTERN = /(?:^|\/)@tencent-ai\/codebuddy-code(?:@[^/]+)?$/i;

export function isWorkBuddyAcpConfig(config: unknown): boolean {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return false;
  const record = config as Record<string, unknown>;
  const source = record.source === "local" ? "local" : "registry";
  if (source === "registry") {
    return typeof record.agentId === "string" && record.agentId.trim() === "codebuddy-code";
  }
  const commandPath = typeof record.commandPath === "string" ? record.commandPath.trim() : "";
  const commandArgs = Array.isArray(record.commandArgs)
    ? record.commandArgs.filter((arg): arg is string => typeof arg === "string")
    : [];
  if (!commandArgs.includes("--acp")) return false;
  if (WORKBUDDY_COMMAND_PATTERN.test(commandPath)) return true;
  return commandArgs.some(
    (arg) => WORKBUDDY_COMMAND_PATTERN.test(arg) || WORKBUDDY_PACKAGE_PATTERN.test(arg),
  );
}
