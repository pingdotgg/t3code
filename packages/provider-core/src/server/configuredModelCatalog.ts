import type { ModelCatalogSettings } from "@t3tools/contracts/modelCatalog";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ProviderHost from "./ProviderHost.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

export class ModelCatalogError extends Schema.TaggedError<ModelCatalogError>()(
  "ModelCatalogError",
  {
    reason: Schema.String,
    authorizationFailed: Schema.optionalKey(Schema.Boolean),
    transient: Schema.optionalKey(Schema.Boolean),
  },
) {}

const isCatalogError = Schema.is(ModelCatalogError);
const REFRESH_MS = 30_000;
const MAX_BYTES = 262_144;
export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly contextLength?: number;
  readonly supportsChat?: boolean;
  readonly supportsTools?: boolean;
}
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

async function readCatalog(response: Response): Promise<ReadonlyArray<CatalogModel>> {
  if (
    !response.ok ||
    response.body === null ||
    Number(response.headers.get("content-length")) > MAX_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      throw new ModelCatalogError({ reason: "Catalog access denied.", authorizationFailed: true });
    throw new ModelCatalogError({
      reason: "Model catalog unavailable.",
      transient: response.status >= 500 || response.status === 408 || response.status === 429,
    });
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_BYTES) throw new ModelCatalogError({ reason: "Model catalog too large." });
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const rows = object(JSON.parse(new TextDecoder().decode(bytes)))?.data;
  if (!Array.isArray(rows) || rows.length > 1024)
    throw new ModelCatalogError({ reason: "Invalid model catalog." });
  return rows.flatMap((row: unknown) => {
    const model = object(row);
    if (!model || !text(model.id)) return [];
    const aliases = model.aliases ?? object(object(model.meta)?.llamaswap)?.aliases;
    const contextLength = [model.context_length, model.context_window].find(
      (length): length is number =>
        typeof length === "number" && Number.isSafeInteger(length) && length > 0,
    );
    return [
      {
        id: model.id,
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(typeof model.supports_chat === "boolean" ? { supportsChat: model.supports_chat } : {}),
        ...(typeof model.supports_tools === "boolean"
          ? { supportsTools: model.supports_tools }
          : {}),
        name: text(model.name) ? model.name : model.id,
        aliases: Array.isArray(aliases) ? aliases.slice(0, 64).filter(text) : [],
      },
    ];
  });
}

export function fetchConfiguredModels(
  settings: ModelCatalogSettings,
  environment: NodeJS.ProcessEnv,
  request: typeof globalThis.fetch = globalThis.fetch,
): Effect.Effect<ReadonlyArray<CatalogModel>, ModelCatalogError> {
  return Effect.tryPromise({
    try: async (signal) => {
      if (!settings.modelCatalogUrl)
        throw new ModelCatalogError({ reason: "Missing catalog URL." });
      const url = new URL(settings.modelCatalogUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new ModelCatalogError({ reason: "Invalid catalog URL." });
      const key = settings.modelCatalogApiKeyEnv;
      if (key && url.protocol !== "https:")
        throw new ModelCatalogError({
          reason: "Catalog authentication requires HTTPS.",
          authorizationFailed: true,
        });
      const token = key && Object.hasOwn(environment, key) ? environment[key] : undefined;
      if (key && (!token || !/^[!-~]+$/u.test(token)))
        throw new ModelCatalogError({
          reason: "Catalog authentication unavailable.",
          authorizationFailed: true,
        });
      return readCatalog(
        await request(url.href, {
          method: "GET",
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
          headers: {
            Accept: "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        }),
      );
    },
    catch: (error) =>
      isCatalogError(error)
        ? error
        : new ModelCatalogError({
            reason: "Model catalog unavailable.",
            transient: !(error instanceof SyntaxError),
          }),
  });
}

/** Resolves labels only. Catalog entries never become selectable models or routing IDs. */
export function makeModelCatalogResolver(
  settings: ModelCatalogSettings,
  environment: NodeJS.ProcessEnv,
  request: typeof globalThis.fetch = globalThis.fetch,
) {
  const configuredUrl = settings.modelCatalogUrl;
  let cached: { until: number; models: ReadonlyArray<CatalogModel> | null } | undefined;
  return Effect.fn("ConfiguredModelCatalog.resolve")(function* (
    models: ReadonlyArray<ServerProviderModel>,
    fresh = false,
  ) {
    if (!configuredUrl || models.length === 0) return models;
    const now = yield* Clock.currentTimeMillis;
    if (fresh || !cached || cached.until <= now) {
      const catalog = yield* fetchConfiguredModels(settings, environment, request).pipe(
        Effect.orElseSucceed(() => null),
      );
      cached = { until: now + REFRESH_MS, models: catalog };
    }
    const catalog = cached.models;
    if (!catalog) return models;
    return models.map((model) => {
      const lookup = Object.hasOwn(settings.modelCatalogAliases ?? {}, model.slug)
        ? settings.modelCatalogAliases![model.slug]!
        : model.slug;
      const matches = catalog.filter((row) => row.id === lookup || row.aliases.includes(lookup));
      if (matches.length !== 1 || matches[0]!.name === model.name) return model;
      const { shortName: _shortName, ...rest } = model;
      return { ...rest, name: matches[0]!.name };
    });
  });
}

/** Shares the same label refresh with every client surface through provider snapshots. */
export const withModelCatalog = Effect.fn("withModelCatalog")(function* (
  source: ManagedServerProvider,
  settings: ModelCatalogSettings,
  environment: NodeJS.ProcessEnv,
  request: typeof globalThis.fetch = globalThis.fetch,
) {
  if (!settings.modelCatalogUrl) return source;
  const host = yield* ProviderHost.ProviderHost;
  const resolve = makeModelCatalogResolver(settings, environment, request);
  const changes = yield* Effect.acquireRelease(PubSub.sliding<ServerProvider>(16), PubSub.shutdown);
  const previous = yield* Ref.make<ServerProvider | null>(null);
  const semaphore = yield* Semaphore.make(1);
  const update = (base: ServerProvider, fresh = false) =>
    semaphore.withPermit(
      Effect.gen(function* () {
        const models =
          base.enabled && base.installed ? yield* resolve(base.models, fresh) : base.models;
        const next = models === base.models ? base : { ...base, models };
        const current = yield* Ref.get(previous);
        if (!Equal.equals(current, next)) {
          yield* Ref.set(previous, next);
          yield* PubSub.publish(changes, next);
        }
        return next;
      }),
    );
  yield* source.streamChanges.pipe(
    Stream.runForEach((base) => update(base)),
    Effect.forkScoped,
  );
  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(REFRESH_MS);
      const instanceId = (yield* source.getSnapshot).instanceId;
      const [genericDemand, instanceDemand] = yield* Effect.all([
        host.shouldRunBackgroundWork({ type: "provider-status" }),
        host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
      ]);
      if (genericDemand || instanceDemand) {
        yield* source.getSnapshot.pipe(Effect.flatMap((base) => update(base)));
      }
    }),
  ).pipe(Effect.forkScoped);
  return {
    ...source,
    getSnapshot: source.getSnapshot.pipe(Effect.flatMap((base) => update(base))),
    refresh: source.refresh.pipe(Effect.flatMap((base) => update(base, true))),
    streamChanges: Stream.fromPubSub(changes),
  } satisfies ManagedServerProvider;
});
