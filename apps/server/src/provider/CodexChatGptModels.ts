import type { ServerProviderModel } from "@t3tools/contracts/server";
import { parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { applyConfiguredCodexReasoningEffort, mapCodexModelCapabilities } from "./CodexProvider.ts";

const CHATGPT_MODELS_URL = "https://api.openai.com/v1/models";

const wholeClientVersion = (version: string | undefined): string | undefined => {
  if (!version) return undefined;
  const parsed = parseSemver(version);
  return parsed ? `${parsed.major}.${parsed.minor}.${parsed.patch}` : undefined;
};

export class ChatGptCatalogError extends Schema.TaggedError<ChatGptCatalogError>()(
  "ChatGptCatalogError",
  { status: Schema.Int },
) {}

const Catalog = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.NonEmptyString,
      display_name: Schema.NonEmptyString,
      visibility: Schema.String,
      default_reasoning_level: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
      supported_reasoning_levels: Schema.optionalKey(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              effort: Schema.NonEmptyString,
              description: Schema.optionalKey(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      ),
    }),
  ),
});

export const fetchChatGptCatalog = Effect.fn("fetchChatGptCatalog")(function* (
  accessToken: string,
  options?: { readonly clientVersion?: string | undefined },
) {
  const http = yield* HttpClient.HttpClient;
  const clientVersion = wholeClientVersion(options?.clientVersion);
  const response = yield* http.execute(
    HttpClientRequest.get(
      CHATGPT_MODELS_URL,
      clientVersion ? { urlParams: { client_version: clientVersion } } : undefined,
    ).pipe(HttpClientRequest.bearerToken(accessToken)),
  );
  if (response.status !== 200) return yield* new ChatGptCatalogError({ status: response.status });
  return yield* response.json;
}, Effect.timeout("15 seconds"));

/**
 * Removes `"audio"` from every model's `input_modalities` while preserving all
 * other fields verbatim so Codex can load the result as `model_catalog_json`.
 * Returns `null` if the payload is not a non-empty catalog (Codex rejects empty catalogs).
 */
export function stripAudioFromModelCatalog(raw: unknown): Record<string, unknown> | null {
  if (
    !Predicate.isObject(raw) ||
    !Predicate.hasProperty(raw, "models") ||
    !Array.isArray(raw.models) ||
    raw.models.length === 0
  ) {
    return null;
  }
  return {
    ...raw,
    models: raw.models.map((entry) => {
      if (
        !Predicate.isObject(entry) ||
        !Predicate.hasProperty(entry, "input_modalities") ||
        !Array.isArray(entry.input_modalities)
      ) {
        return entry;
      }
      return {
        ...entry,
        input_modalities: entry.input_modalities.filter((modality) => modality !== "audio"),
      };
    }),
  };
}

export const chatGptModels = Effect.fn("chatGptModels")(function* (
  accessToken: string,
  nativeModels: ReadonlyArray<ServerProviderModel>,
  configuredEffort: string | undefined,
) {
  const catalog = yield* fetchChatGptCatalog(accessToken).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Catalog)),
  );
  const models = catalog.models
    .filter((model) => model.visibility === "list")
    .map((model): ServerProviderModel => {
      const native = nativeModels.find((candidate) => candidate.slug === model.slug);
      // A pinned Codex CLI can predate a model the account already has; the catalog still lists its efforts.
      const catalogCapabilities =
        model.default_reasoning_level && model.supported_reasoning_levels
          ? mapCodexModelCapabilities({
              id: model.slug,
              model: model.slug,
              displayName: model.display_name,
              description: "",
              hidden: false,
              isDefault: false,
              defaultReasoningEffort: model.default_reasoning_level,
              supportedReasoningEfforts: model.supported_reasoning_levels.map((level) => ({
                reasoningEffort: level.effort,
                description: level.description ?? "",
              })),
            })
          : null;
      return {
        ...native,
        supportsAudioInput: false,
        capabilities: native?.capabilities ?? catalogCapabilities,
        slug: model.slug,
        name: model.display_name,
        isCustom: false,
      };
    });
  return applyConfiguredCodexReasoningEffort(models, configuredEffort);
});
