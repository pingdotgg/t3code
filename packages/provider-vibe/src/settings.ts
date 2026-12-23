import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_VIBE_LOCAL_MODEL_ID = "devstral-small-2";

export const VIBE_MODEL_ENVIRONMENT_VARIABLES = ["VIBE_PROVIDERS", "VIBE_MODELS"] as const;

/** Vibe resolves these setting names case-insensitively on every platform. */
export function vibeModelEnvironmentVariableKey(name: string): string {
  const upper = name.toUpperCase();
  return VIBE_MODEL_ENVIRONMENT_VARIABLES.some((variable) => variable === upper) ? upper : name;
}

const localModelFieldVisibility = { field: "localModelEnabled", values: ["true"] };

export const VibeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("vibe-app-server").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Mistral Vibe app server binary.",
        providerSettingsForm: { placeholder: "vibe-app-server", clearWhenEmpty: "omit" },
      }),
    ),
    localModelEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Use a local model",
        description:
          "Point Vibe's local model option at an OpenAI-compatible server such as vLLM, Ollama, LM Studio, or llama.cpp.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    localModelBaseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("http://127.0.0.1:11434/v1")),
      Schema.annotateKey({
        title: "Local API URL",
        description:
          "OpenAI-compatible endpoint. vLLM commonly uses port 8000; Ollama normally uses port 11434.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:11434/v1",
          clearWhenEmpty: "omit",
          visibleWhen: localModelFieldVisibility,
        },
      }),
    ),
    localModelId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_VIBE_LOCAL_MODEL_ID)),
      Schema.annotateKey({
        title: "Local model ID",
        description:
          "Model ID exposed by your server, for example mistralai/Devstral-Small-2-24B-Instruct-2512 or an Ollama model name.",
        providerSettingsForm: {
          placeholder: DEFAULT_VIBE_LOCAL_MODEL_ID,
          clearWhenEmpty: "omit",
          visibleWhen: localModelFieldVisibility,
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "localModelEnabled", "localModelBaseUrl", "localModelId"],
  },
);
export type VibeSettings = typeof VibeSettings.Type;
