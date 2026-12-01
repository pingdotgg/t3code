import {
  ProviderSetupError,
  type ServerProviderAuth,
  type ServerProviderModel,
  type TraeCliSettings,
  type ModelSelection,
} from "@t3tools/contracts";
import {
  createModelCapabilities,
  getModelSelectionBooleanOptionValue,
} from "@t3tools/shared/model";
import type { CodexAppServerClient } from "effect-codex-app-server/client";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
import { reasoningEffortLabel } from "./CodexProvider.ts";
import { formatTokens } from "@t3tools/shared/usageFormat";

export function normalizeTraeCliPayload(method: string, payload: unknown): unknown {
  if (!Predicate.isObject(payload) || Array.isArray(payload)) return payload;
  if (method === "remoteControl/status/changed") {
    return { serverName: "TRAE", ...payload };
  }
  const normalizeThread = (thread: unknown) =>
    Predicate.isObject(thread) && !Array.isArray(thread) ? { projectId: null, ...thread } : thread;
  if ("thread" in payload) return { ...payload, thread: normalizeThread(payload.thread) };
  if (method === "thread/list" && "data" in payload && Array.isArray(payload.data)) {
    return { ...payload, data: payload.data.map(normalizeThread) };
  }
  return payload;
}

export const traeCliAppServerArgs = (launchArgs: string) => [
  "app-server",
  "--stdio",
  ...tokenizeCliArgs(launchArgs),
];

export function traeCliEnvironment(
  settings: TraeCliSettings,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { ...environment, ...(settings.homePath ? { TRAE_HOME: settings.homePath } : {}) };
}

const TraeCliAccountResponse = Schema.Struct({
  requiresOpenaiAuth: Schema.Boolean,
  account: Schema.optionalKey(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("trae"), userId: Schema.String }),
        Schema.Struct({ type: Schema.Literal("apiKey") }),
        Schema.Struct({ type: Schema.Literal("chatgpt"), email: Schema.String }),
      ]),
    ),
  ),
});

const decodeAccount = Schema.decodeUnknownEffect(TraeCliAccountResponse);

export const parseTraeCliAccount = Effect.fn("TraeCliProvider.parseAccount")(function* (
  response: unknown,
): Effect.fn.Return<ServerProviderAuth, Schema.SchemaError> {
  const { account, requiresOpenaiAuth } = yield* decodeAccount(response);
  if (!account) {
    return { status: requiresOpenaiAuth ? "unauthenticated" : "unknown" };
  }
  return {
    status: "authenticated",
    type: account.type,
    ...(account.type === "trae" ? { label: account.userId } : {}),
    ...(account.type === "chatgpt" ? { email: account.email } : {}),
  };
});

const TraeCliModelListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      displayName: Schema.String,
      isDefault: Schema.Boolean,
      businessMetadata: Schema.optionalKey(
        Schema.Struct({
          variants: Schema.optionalKey(
            Schema.Struct({
              max_key: Schema.optionalKey(Schema.NullOr(Schema.String)),
              standard_context_window: Schema.optionalKey(Schema.NullOr(Schema.Number)),
              max_context_window: Schema.optionalKey(Schema.NullOr(Schema.Number)),
            }),
          ),
        }),
      ),
      defaultReasoningEffort: Schema.optionalKey(Schema.NullOr(Schema.String)),
      supportedReasoningEfforts: Schema.optionalKey(
        Schema.Array(Schema.Struct({ reasoningEffort: Schema.String, description: Schema.String })),
      ),
    }),
  ),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeModels = Schema.decodeUnknownEffect(TraeCliModelListResponse);

export const parseTraeCliModels = Effect.fn("TraeCliProvider.parseModels")(function* (
  response: unknown,
) {
  const page = yield* decodeModels(response);
  const models: ReadonlyArray<ServerProviderModel> = page.data.map((model) => {
    const variants = model.businessMetadata?.variants;
    const standardWindow = variants?.standard_context_window;
    const maxWindow = variants?.max_context_window;
    const maxDescription =
      standardWindow != null && standardWindow > 0 && maxWindow != null && maxWindow > 0
        ? `${formatTokens(standardWindow)} → ${formatTokens(maxWindow)}`
        : undefined;
    return {
      slug: model.model,
      name: model.displayName,
      isCustom: false,
      isDefault: model.isDefault,
      supportsTextGeneration: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          ...(model.supportedReasoningEfforts?.length
            ? [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select" as const,
                  ...(model.defaultReasoningEffort
                    ? { currentValue: model.defaultReasoningEffort }
                    : {}),
                  options: model.supportedReasoningEfforts.map((effort) => ({
                    id: effort.reasoningEffort,
                    label: reasoningEffortLabel(effort.reasoningEffort),
                    description: effort.description,
                    isDefault: effort.reasoningEffort === model.defaultReasoningEffort,
                  })),
                },
              ]
            : []),
          ...(model.businessMetadata?.variants?.max_key?.trim()
            ? [
                {
                  id: "maxMode",
                  label: "Max Mode",
                  type: "boolean" as const,
                  currentValue: false,
                  ...(maxDescription ? { description: maxDescription } : {}),
                },
              ]
            : []),
        ],
      }),
    };
  });
  return { models, nextCursor: page.nextCursor };
});

export function traeCliModelBackendVariant(modelSelection: ModelSelection): "max" | "standard" {
  return getModelSelectionBooleanOptionValue(modelSelection, "maxMode") === true
    ? "max"
    : "standard";
}

export const applyTraeCliModelSelection = Effect.fn("TraeCliProvider.applyModelSelection")(
  function* (
    client: CodexAppServerClient["Service"],
    threadId: string,
    modelSelection: ModelSelection | undefined,
  ) {
    if (modelSelection === undefined) return;
    yield* client.raw
      .request("thread/settings/update", {
        threadId,
        model: modelSelection.model,
        modelBackendVariant: traeCliModelBackendVariant(modelSelection),
      })
      .pipe(
        Effect.catchTags({
          CodexAppServerRequestError: (cause) => {
            if (cause.code !== -32601) return Effect.fail(cause);
            return Effect.fail(
              new ProviderSetupError({
                instanceId: modelSelection.instanceId,
                operation: "model-settings",
                detail:
                  "This TRAE CLI does not support the required model settings API. Run `traecli update` on the server to install the latest version, then retry.",
                cause,
              }),
            );
          },
        }),
      );
  },
);

export function traeCliModelsWithCustom(
  models: ReadonlyArray<ServerProviderModel>,
  settings: TraeCliSettings,
) {
  const defaultCapabilities =
    models.find((model) => model.isDefault)?.capabilities ?? models[0]?.capabilities ?? null;
  const fallback = defaultCapabilities
    ? {
        ...defaultCapabilities,
        optionDescriptors: defaultCapabilities.optionDescriptors?.filter(
          ({ id }) => id !== "maxMode",
        ),
      }
    : null;
  return providerModelsFromSettings(models, settings.customModels, fallback).map((model) => ({
    ...model,
    supportsTextGeneration: false,
  }));
}
