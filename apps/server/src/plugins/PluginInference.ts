// @effect-diagnostics globalFetch:off -- Bound streaming reads and forbid redirects before reading gateway data.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  PluginInferenceError,
  PluginInferenceStatus,
  type PluginInferenceReadInput,
} from "@t3tools/contracts";

import * as PluginCatalog from "./PluginCatalog.ts";

const decodeModels = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);
const decodeStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    servers: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        active: Schema.Int,
        queued: Schema.Int,
      }),
    ),
    compute: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        cache: Schema.Struct({
          reporting: Schema.Boolean,
          cachedTokens: Schema.optionalKey(Schema.Int),
        }),
      }),
    ),
  }),
);
const decodeResult = Schema.decodeUnknownSync(PluginInferenceStatus);

async function readJson(url: URL, token: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Inference endpoint unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(json + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > 512 * 1024) throw new Error("Inference response exceeds limit");
      json += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export const read = Effect.fn("PluginInference.read")(function* (input: PluginInferenceReadInput) {
  const catalog = yield* PluginCatalog.PluginCatalog;
  const resolveEndpoint = Effect.map(catalog.listEnabled, (manifests) =>
    manifests
      .find(({ id }) => id === input.pluginId)
      ?.contributes?.inferenceEndpoints?.find(({ id }) => id === input.endpointId),
  );
  const endpoint = yield* resolveEndpoint;
  if (!endpoint) return yield* new PluginInferenceError({ reason: "disabled" });
  const env = endpoint.baseUrlEnv;
  const unconfigured = () => new PluginInferenceError({ reason: "unconfigured" });
  const address = yield* Config.String(env).pipe(Effect.mapError(unconfigured));
  const token = yield* Config.String(env.replace(/_URL$/, "_TOKEN")).pipe(
    Effect.mapError(unconfigured),
  );
  const base = URL.parse(address);
  if (
    !base ||
    !token ||
    !["http:", "https:"].includes(base.protocol) ||
    !["127.0.0.1", "[::1]"].includes(base.hostname) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    return yield* new PluginInferenceError({ reason: "unconfigured" });
  }
  const modelsUrl = new URL(base);
  modelsUrl.pathname = `${base.pathname.replace(/\/+$/, "")}/models`;
  const result = yield* Effect.tryPromise({
    try: async (signal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      const [models, status] = await Promise.all([
        readJson(modelsUrl, token, deadline)
          .then(decodeModels)
          .catch(() => undefined),
        readJson(new URL("/status", base), token, deadline).then(decodeStatus),
      ]);
      const caches = new Map(status.compute.map(({ id, cache }) => [id, cache]));
      return decodeResult({
        ...(models ? { models: [...new Set(models.data.map(({ id }) => id))] } : {}),
        servers: status.servers.map((server) => {
          const cache = caches.get(server.id);
          return {
            ...server,
            ...(cache?.reporting && cache.cachedTokens !== undefined
              ? { cachedTokens: cache.cachedTokens }
              : {}),
          };
        }),
      });
    },
    catch: () => new PluginInferenceError({ reason: "unavailable" }),
  });
  if (!(yield* resolveEndpoint)) return yield* new PluginInferenceError({ reason: "disabled" });
  return result;
});
