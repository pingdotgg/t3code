import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  type BraintrustPromptScope,
  type ResolvedBraintrustConfig,
  resolveBraintrustConfig,
  selectPromptSlugForScope,
} from "./BraintrustConfig.ts";

const FETCH_TIMEOUT = Duration.seconds(10);

export class BraintrustPromptNotConfiguredError extends Schema.TaggedError<BraintrustPromptNotConfiguredError>()(
  "BraintrustPromptNotConfiguredError",
  {
    missing: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Braintrust prompt loading is not configured (missing: ${this.missing.join(", ")}).`;
  }
}

export class BraintrustPromptNotFoundError extends Schema.TaggedError<BraintrustPromptNotFoundError>()(
  "BraintrustPromptNotFoundError",
  {
    project: Schema.String,
    slug: Schema.String,
    environment: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const envPart = this.environment === undefined ? "" : ` (environment: ${this.environment})`;
    return `Braintrust prompt "${this.slug}" was not found in project "${this.project}"${envPart}.`;
  }
}

export class BraintrustPromptRequestError extends Schema.TaggedError<BraintrustPromptRequestError>()(
  "BraintrustPromptRequestError",
  {
    slug: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Failed to fetch Braintrust prompt "${this.slug}".`
      : `Braintrust returned HTTP ${this.status} while fetching prompt "${this.slug}".`;
  }
}

export class BraintrustPromptInvalidError extends Schema.TaggedError<BraintrustPromptInvalidError>()(
  "BraintrustPromptInvalidError",
  {
    slug: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Braintrust prompt "${this.slug}" is invalid: ${this.reason}.`;
  }
}

export type BraintrustPromptError =
  | BraintrustPromptNotConfiguredError
  | BraintrustPromptNotFoundError
  | BraintrustPromptRequestError
  | BraintrustPromptInvalidError;

export interface LoadedBraintrustPrompt {
  readonly id: string;
  readonly slug: string;
  readonly version: string;
  readonly systemPrompt: string;
}

export interface ResolvedBraintrustThreadPrompt {
  readonly id: string;
  readonly slug: string;
  readonly version: string;
  readonly scope: BraintrustPromptScope;
  readonly systemPrompt: string;
}

export interface BraintrustPromptCacheEntrySummary {
  readonly slug: string;
  readonly status: "loaded" | "missing" | "error";
  readonly id?: string | undefined;
  readonly version?: string | undefined;
  readonly fetchedAtMs: number;
}

export interface BraintrustPromptStatus {
  readonly configured: boolean;
  readonly apiKeyConfigured: boolean;
  readonly apiUrl: string;
  readonly project: string | undefined;
  readonly environment: string | undefined;
  readonly cacheTtlMs: number;
  readonly slugs: {
    readonly defaultSlug: string;
    readonly portfolioSlug: string | undefined;
    readonly propertySlug: string | undefined;
    readonly usingPlaceholderDefault: boolean;
  };
  readonly cached: ReadonlyArray<BraintrustPromptCacheEntrySummary>;
}

const BraintrustContentPartSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const BraintrustMessageSchema = Schema.Struct({
  role: Schema.String,
  content: Schema.Union([Schema.String, Schema.Array(BraintrustContentPartSchema)]),
});

const BraintrustPromptObjectSchema = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  _xact_id: Schema.optional(Schema.String),
  prompt_data: Schema.optional(
    Schema.Struct({
      prompt: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          messages: Schema.optional(Schema.Array(BraintrustMessageSchema)),
          content: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

const BraintrustPromptListResponseSchema = Schema.Struct({
  objects: Schema.Array(BraintrustPromptObjectSchema),
});

type BraintrustPromptObject = typeof BraintrustPromptObjectSchema.Type;

const decodePromptListResponse = Schema.decodeUnknownEffect(BraintrustPromptListResponseSchema);
const decodeSinglePromptResponse = Schema.decodeUnknownEffect(BraintrustPromptObjectSchema);

function messageContentText(content: (typeof BraintrustMessageSchema.Type)["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === undefined || part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

/** Extract the system prompt text from a Braintrust `/v1/prompt` object. */
function parseBraintrustPromptObject(
  object: BraintrustPromptObject,
): Effect.Effect<LoadedBraintrustPrompt, BraintrustPromptInvalidError> {
  const prompt = object.prompt_data?.prompt;
  const systemMessages = (prompt?.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => messageContentText(message.content).trim())
    .filter((text) => text.length > 0);

  const fallbackCompletion =
    prompt?.type === "completion" && typeof prompt.content === "string"
      ? prompt.content.trim()
      : "";

  const systemPrompt = systemMessages.length > 0 ? systemMessages.join("\n\n") : fallbackCompletion;
  if (systemPrompt.length === 0) {
    return Effect.fail(
      new BraintrustPromptInvalidError({
        slug: object.slug,
        reason: "prompt contains no non-empty system message",
      }),
    );
  }

  return Effect.succeed({
    id: object.id,
    slug: object.slug,
    version: object._xact_id ?? "latest",
    systemPrompt,
  });
}

/** Render simple `{{property_name}}` placeholders when present in a system prompt template. */
function renderBraintrustPromptTemplate(
  template: string,
  variables: { readonly propertyName?: string | undefined },
): string {
  if (variables.propertyName === undefined || !template.includes("{{")) return template;
  return template.replaceAll(/\{\{\s*property_name\s*\}\}/g, variables.propertyName);
}

function buildBraintrustPromptUrl(input: {
  readonly apiUrl: string;
  readonly project: string;
  readonly slug: string;
  readonly environment?: string | undefined;
}): string {
  const url = new URL("/v1/prompt", `${input.apiUrl}/`);
  url.searchParams.set("project_name", input.project);
  url.searchParams.set("slug", input.slug);
  url.searchParams.set("limit", "1");
  if (input.environment !== undefined) {
    url.searchParams.set("environment", input.environment);
  }
  return url.toString();
}

export class BraintrustPrompts extends Context.Service<
  BraintrustPrompts,
  {
    readonly resolveForThread: (input: {
      readonly scope: BraintrustPromptScope;
      readonly propertyName?: string | undefined;
    }) => Effect.Effect<ResolvedBraintrustThreadPrompt | undefined>;
    readonly fetchPrompt: (
      slug: string,
    ) => Effect.Effect<LoadedBraintrustPrompt, BraintrustPromptError>;
    readonly warm: () => Effect.Effect<void>;
    readonly status: () => Effect.Effect<BraintrustPromptStatus>;
  }
>()("t3/braintrust/BraintrustPrompts") {}

type CacheEntry =
  | {
      readonly status: "loaded";
      readonly prompt: LoadedBraintrustPrompt;
      readonly fetchedAtMs: number;
    }
  | {
      readonly status: "missing" | "error";
      readonly lastKnown?: LoadedBraintrustPrompt | undefined;
      readonly fetchedAtMs: number;
    };

export const makeBraintrustPrompts = Effect.fn("BraintrustPrompts.make")(function* (
  config: ResolvedBraintrustConfig,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const cache = yield* Ref.make(new Map<string, CacheEntry>());
  const inflight = yield* Ref.make(
    new Map<string, Deferred.Deferred<LoadedBraintrustPrompt, BraintrustPromptError>>(),
  );

  const missingConfiguration = (): ReadonlyArray<string> => [
    ...(config.apiKey === undefined ? ["BRAINTRUST_API_KEY"] : []),
    ...(config.project === undefined ? ["BRAINTRUST_PROJECT"] : []),
  ];

  const fetchPromptUnbounded = Effect.fn("BraintrustPrompts.fetchPrompt")(function* (
    slug: string,
  ): Effect.fn.Return<LoadedBraintrustPrompt, BraintrustPromptError> {
    const missing = missingConfiguration();
    if (missing.length > 0 || config.apiKey === undefined || config.project === undefined) {
      return yield* new BraintrustPromptNotConfiguredError({ missing: [...missing] });
    }

    const requestUrl = buildBraintrustPromptUrl({
      apiUrl: config.apiUrl,
      project: config.project,
      slug,
      environment: config.environment,
    });
    const request = HttpClientRequest.get(requestUrl).pipe(
      HttpClientRequest.bearerToken(config.apiKey),
      HttpClientRequest.setHeader("accept", "application/json"),
    );

    const response = yield* httpClient
      .execute(request)
      .pipe(Effect.mapError((cause) => new BraintrustPromptRequestError({ slug, cause })));

    if (response.status === 404) {
      return yield* new BraintrustPromptNotFoundError({
        project: config.project,
        slug,
        ...(config.environment === undefined ? {} : { environment: config.environment }),
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new BraintrustPromptRequestError({
        slug,
        status: response.status,
        cause: new Error(`HTTP ${response.status}`),
      });
    }

    const body = yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new BraintrustPromptInvalidError({
            slug,
            reason: "response body is not valid JSON",
            cause,
          }),
      ),
    );

    const candidate = yield* decodePromptListResponse(body).pipe(
      Effect.map((list) => list.objects.find((entry) => entry.slug === slug) ?? list.objects[0]),
      Effect.catch(() => decodeSinglePromptResponse(body)),
      Effect.mapError(
        (cause) =>
          new BraintrustPromptInvalidError({
            slug,
            reason: "response payload does not match Braintrust prompt schema",
            cause,
          }),
      ),
    );

    if (candidate === undefined) {
      return yield* new BraintrustPromptNotFoundError({
        project: config.project,
        slug,
        ...(config.environment === undefined ? {} : { environment: config.environment }),
      });
    }

    return yield* parseBraintrustPromptObject(candidate);
  });

  // One deadline for the request and its body: headers can arrive and the body still stall.
  const fetchPromptUncached = (slug: string) =>
    fetchPromptUnbounded(slug).pipe(
      Effect.timeoutOrElse({
        duration: FETCH_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new BraintrustPromptRequestError({ slug, cause: new Error("request timed out") }),
          ),
      }),
    );

  const loadSlugCached = Effect.fn("BraintrustPrompts.loadSlugCached")(function* (
    slug: string,
  ): Effect.fn.Return<LoadedBraintrustPrompt | undefined> {
    if (missingConfiguration().length > 0) return undefined;

    const nowMs = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(cache)).get(slug);
    if (cached !== undefined && nowMs - cached.fetchedAtMs < config.cacheTtlMs) {
      return cached.status === "loaded" ? cached.prompt : cached.lastKnown;
    }

    const deferred = yield* Deferred.make<LoadedBraintrustPrompt, BraintrustPromptError>();
    const flight = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = yield* Ref.modify(inflight, (current) => {
          const prior = current.get(slug);
          if (prior !== undefined) return [prior, current] as const;
          const next = new Map(current);
          next.set(slug, deferred);
          return [undefined, next] as const;
        });

        if (existing !== undefined) {
          return { joined: true as const, deferred: existing };
        }

        const fetchedExit = yield* Effect.exit(restore(fetchPromptUncached(slug))).pipe(
          Effect.ensuring(
            Ref.update(inflight, (current) => {
              const next = new Map(current);
              next.delete(slug);
              return next;
            }),
          ),
        );

        if (Exit.isFailure(fetchedExit) && Cause.hasInterruptsOnly(fetchedExit.cause)) {
          // Fail concurrent waiters cleanly instead of propagating this fiber's interruption.
          yield* Deferred.fail(
            deferred,
            new BraintrustPromptRequestError({
              slug,
              cause: new Error("Prompt fetch interrupted"),
            }),
          );
          return yield* Effect.interrupt;
        }

        yield* Deferred.done(deferred, fetchedExit);
        return { joined: false as const, exit: fetchedExit };
      }),
    );

    if (flight.joined) {
      return yield* Deferred.await(flight.deferred).pipe(
        Effect.orElseSucceed(() =>
          cached?.status === "loaded" ? cached.prompt : cached?.lastKnown,
        ),
      );
    }

    const { exit } = flight;
    const fetchedAtMs = yield* Clock.currentTimeMillis;
    if (Exit.isSuccess(exit)) {
      yield* Ref.update(cache, (current) => {
        const next = new Map(current);
        next.set(slug, { status: "loaded", prompt: exit.value, fetchedAtMs });
        return next;
      });
      return exit.value;
    }

    const previousPrompt = cached?.status === "loaded" ? cached.prompt : cached?.lastKnown;
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    const isMissing = error?._tag === "BraintrustPromptNotFoundError";

    yield* Ref.update(cache, (current) => {
      const next = new Map(current);
      next.set(slug, {
        status: isMissing ? "missing" : "error",
        ...(previousPrompt === undefined ? {} : { lastKnown: previousPrompt }),
        fetchedAtMs,
      });
      return next;
    });

    // Only log once per backoff window so missing placeholder slugs stay quiet on hot turns.
    yield* Effect.logWarning("Braintrust system prompt unavailable; continuing without it.", {
      slug,
      project: config.project,
      status: isMissing ? "missing" : "error",
      usingPlaceholderDefault: config.prompts.usingPlaceholderDefault,
    });
    return previousPrompt;
  });

  const resolveForThread = Effect.fn("BraintrustPrompts.resolveForThread")(function* (input: {
    readonly scope: BraintrustPromptScope;
    readonly propertyName?: string | undefined;
  }): Effect.fn.Return<ResolvedBraintrustThreadPrompt | undefined> {
    const slug = selectPromptSlugForScope(config.prompts, input.scope);
    const loaded = yield* loadSlugCached(slug);
    if (loaded === undefined) return undefined;
    return {
      id: loaded.id,
      slug: loaded.slug,
      version: loaded.version,
      scope: input.scope,
      systemPrompt: renderBraintrustPromptTemplate(loaded.systemPrompt, {
        propertyName: input.propertyName,
      }),
    };
  });

  const warm = Effect.fn("BraintrustPrompts.warm")(function* () {
    if (missingConfiguration().length > 0) return;
    const uniqueSlugs = Array.from(
      new Set(
        [
          config.prompts.defaultSlug,
          config.prompts.portfolioSlug,
          config.prompts.propertySlug,
        ].filter((slug): slug is string => slug !== undefined),
      ),
    );
    yield* Effect.forEach(uniqueSlugs, (slug) => loadSlugCached(slug), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const status = Effect.fn("BraintrustPrompts.status")(function* () {
    const entries = yield* Ref.get(cache);
    const cached: Array<BraintrustPromptCacheEntrySummary> = [];
    for (const [slug, entry] of entries) {
      cached.push({
        slug,
        status: entry.status,
        ...(entry.status === "loaded"
          ? { id: entry.prompt.id, version: entry.prompt.version }
          : entry.lastKnown === undefined
            ? {}
            : { id: entry.lastKnown.id, version: entry.lastKnown.version }),
        fetchedAtMs: entry.fetchedAtMs,
      });
    }
    return {
      configured: missingConfiguration().length === 0,
      apiKeyConfigured: config.apiKey !== undefined,
      apiUrl: config.apiUrl,
      project: config.project,
      environment: config.environment,
      cacheTtlMs: config.cacheTtlMs,
      slugs: config.prompts,
      cached,
    } satisfies BraintrustPromptStatus;
  });

  return BraintrustPrompts.of({
    resolveForThread,
    fetchPrompt: fetchPromptUncached,
    warm,
    status,
  });
});

export const layer = Layer.effect(
  BraintrustPrompts,
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const policyOption = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const policy = Option.isSome(policyOption)
      ? policyOption.value.document?.braintrust
      : undefined;
    const config = resolveBraintrustConfig({ env, policy });
    return yield* makeBraintrustPrompts(config);
  }),
);
