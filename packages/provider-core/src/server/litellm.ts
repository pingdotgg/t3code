/**
 * Runs an existing harness through a LiteLLM gateway. Claude can ask `lite`
 * for its key during a session. Codex and OpenCode get their key and models
 * from `lite <harness>` at launch.
 */
import {
  isCategorizedLiteLLMRequestTag,
  parseLiteLLMRequestTags,
  ProviderSetupError,
  REQUEST_TAG_MAX_CHARS,
  type ModelCapabilities,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderDriver, ProviderDriverCreateInput, ProviderInstance } from "./driver.ts";
import { priceLiteLLMTurn, readLiteLLMUsage, type LiteLLMUsage } from "./litellmUsage.ts";
import { makeUnavailableUsageLimits } from "./usageLimits.ts";
import type { ProviderTextGeneration } from "./textGeneration.ts";
import { ProviderDriverError } from "./errors.ts";
import { mergeProviderInstanceEnvironment } from "./instanceEnvironment.ts";
import * as ProviderAuthFlow from "./providerAuthFlow.ts";
import * as ProviderAdapter from "./ProviderAdapter.ts";
import * as ProviderHost from "./ProviderHost.ts";
import type { ManagedServerProvider } from "./snapshot.ts";
import { spawnAndCollect } from "./snapshotProbe.ts";

export type LiteLLMHarness = "claude" | "codex" | "opencode";

const MINIMUM_LITELLM_CLI_VERSION = "1.102.0";
const INSTALL_HINT = "Install the LiteLLM CLI with `uv tool install 'litellm[cli]'`.";
const STATUS_TTL_MS = 60_000;
/** `lite login` gives up after 300 s (`pkce_login.py` LOGIN_TIMEOUT_SECONDS). */
const LOGIN_TIMEOUT_MS = 300_000;
/** `lite` renews a key only inside this window (CLI_TOKEN_FRESHNESS_BUFFER_SECONDS). */
const LITE_RENEWAL_WINDOW_MS = 6 * 60_000;

const TokenMetadata = Schema.fromJsonString(
  Schema.Struct({
    expires_at: Schema.optional(Schema.Number),
    base_url: Schema.optional(Schema.String),
    token_endpoint: Schema.optional(Schema.String),
  }),
);
const decodeTokenMetadata = Schema.decodeUnknownOption(TokenMetadata);
// Idle renewal must not race a HYR Code sign-in or sign-out of the shared login.
const liteLLMAuthGate = Semaphore.makeUnsafe(1);

export type LiteLLMAuthState =
  | { readonly status: "authenticated" }
  | { readonly status: "unauthenticated" | "unavailable"; readonly message: string };

export interface LiteLLMStatus {
  readonly usage?: LiteLLMUsage;
  readonly auth: LiteLLMAuthState;
  /** Gateway model ids; absent while signed out or when the gateway could not list them. */
  readonly models?: ReadonlyArray<string> | undefined;
}

/** A LiteLLM failure T3 explains itself, shown to the user as is. */
export class LiteLLMGatewayError extends Schema.TaggedError<LiteLLMGatewayError>()(
  "LiteLLMGatewayError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const CLAUDE_LITE_EXECUTABLE_ENV = "T3CODE_LITELLM_CLAUDE_LITE";
const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Apply the gateway credentials at flag priority, including for Claude's isolated queries. */
export function liteLLMClaudeLaunch<Settings extends object | string | undefined>(
  settings: Settings,
  environment: NodeJS.ProcessEnv = {},
) {
  const lite = environment[CLAUDE_LITE_EXECUTABLE_ENV];
  if (!lite) return { settings, environment };
  const gateway = environment.LITELLM_PROXY_URL?.trim().replace(/\/+$/, "");
  if (!gateway || typeof settings === "string")
    return { settings, environment: { ...environment, [CLAUDE_LITE_EXECUTABLE_ENV]: undefined } };
  const env = settings && "env" in settings && Predicate.isObject(settings.env) ? settings.env : {};
  const quotedGateway = quoteShell(gateway);
  return {
    settings: {
      ...(typeof settings === "object" ? settings : {}),
      // Managed Claude settings can override the gateway even when it is set by a flag.
      apiKeyHelper: `[ "$ANTHROPIC_BASE_URL" = ${quotedGateway} ] && exec ${quoteShell(lite)} --base-url ${quotedGateway} auth print-token`,
      env: {
        ...env,
        ANTHROPIC_BASE_URL: gateway,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      },
    },
    environment,
  };
}

/**
 * `--version` goes straight to the harness: it needs no gateway, and `lite` would
 * print its routing banner, verify the key over the network and fail when signed
 * out. OpenCode: T3 passes `OPENCODE_CONFIG_CONTENT={}` by default, and `lite
 * opencode` only injects its gateway provider when that variable is unset.
 */
export const liteLLMShimScript = (harness: LiteLLMHarness): string =>
  [
    "#!/bin/sh",
    "# Written by HYR Code for a LiteLLM provider instance. Rewritten on every start.",
    `if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then exec ${harness} --version; fi`,
    ...(harness === "opencode"
      ? ['if [ "${OPENCODE_CONFIG_CONTENT-}" = "{}" ]; then unset OPENCODE_CONFIG_CONTENT; fi']
      : []),
    ...requestTagShimLines(harness),
    ...(harness === "claude"
      ? [
          `if [ -n "\${${CLAUDE_LITE_EXECUTABLE_ENV}-}" ]; then`,
          `  unset ${CLAUDE_LITE_EXECUTABLE_ENV} ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN`,
          '  export ENABLE_TOOL_SEARCH="${ENABLE_TOOL_SEARCH-true}"',
          '  export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY="${CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY-1}"',
          '  exec claude "$@"',
          "fi",
        ]
      : []),
    `exec lite ${harness} "$@"`,
    "",
  ].join("\n");

/** T3 sets this per session; the shim turns it into the harness's own header setting. */
const LITELLM_REQUEST_TAGS_ENV = "LITELLM_REQUEST_TAGS";
const PROJECT_TAG_PREFIX = "project:";
const JIRA_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
// Fit complete encoded characters within the HTTP header tag's length limit.
const requestTagFromName = (prefix: string, name: string) => {
  let tag = prefix;
  for (const character of name
    .replace(/[,\s]+/g, " ")
    .trim()
    .toWellFormed()) {
    const encoded = /^[ -~]$/.test(character) ? character : encodeURIComponent(character);
    if (tag.length + encoded.length > REQUEST_TAG_MAX_CHARS) break;
    tag += encoded;
  }
  return tag === prefix ? undefined : tag.trimEnd();
};
const TAGS_SET = `[ -n "\${${LITELLM_REQUEST_TAGS_ENV}-}" ]`;

/**
 * Claude reads extra headers from `ANTHROPIC_CUSTOM_HEADERS`. Codex reads them from
 * the provider `lite` adds; the override must come before the subcommand
 * (BerriAI/litellm#40651). OpenCode merges a config file over the one `lite` passes.
 */
const requestTagShimLines = (harness: LiteLLMHarness): ReadonlyArray<string> => {
  switch (harness) {
    case "claude":
      return [
        `if ${TAGS_SET}; then export ANTHROPIC_CUSTOM_HEADERS="x-litellm-tags: $${LITELLM_REQUEST_TAGS_ENV}\${ANTHROPIC_CUSTOM_HEADERS:+`,
        `$ANTHROPIC_CUSTOM_HEADERS}"; fi`,
      ];
    case "codex":
      return [
        `if ${TAGS_SET}; then set -- -c 'model_providers.litellm.env_http_headers={"x-litellm-tags"="${LITELLM_REQUEST_TAGS_ENV}"}' "$@"; fi`,
      ];
    case "opencode":
      return [
        `if ${TAGS_SET} && [ -z "\${OPENCODE_CONFIG-}" ]; then export OPENCODE_CONFIG="$(dirname "$0")/${OPENCODE_TAGS_CONFIG}"; fi`,
      ];
  }
};

const OPENCODE_TAGS_CONFIG = "opencode-request-tags.json";
const openCodeTagsConfig = `{"provider":{"litellm":{"options":{"headers":{"x-litellm-tags":"{env:${LITELLM_REQUEST_TAGS_ENV}}"}}}}}`;

const CLI_VERSION_PATTERN = /LiteLLM Proxy CLI Version:\s*v?(\d+\.\d+\.\d+)/;
const parseLiteLLMCliVersion = (output: string): string | undefined =>
  CLI_VERSION_PATTERN.exec(output)?.[1];

const LOGIN_URL_PATTERN = /Opening browser to:\s*(https?:\/\/\S+)/;
const parseLiteLLMLoginUrl = (output: string): string | undefined =>
  LOGIN_URL_PATTERN.exec(output)?.[1];

const GatewayModels = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isNonEmpty()) })),
);
const decodeGatewayModels = Schema.decodeUnknownOption(GatewayModels);
export const parseLiteLLMModelIds = (stdout: string): ReadonlyArray<string> | undefined =>
  Option.getOrUndefined(decodeGatewayModels(stdout.trim()))?.map((model) => model.id);

/**
 * `lite` explains a failed `auth print-token` on stderr, without the key. A
 * missing gateway URL shows up as a key "not for this server", because `lite`
 * then falls back to localhost:4000.
 */
export const liteLLMSignedOutMessage = (stderr: string, hasGatewayUrl: boolean): string => {
  const reason =
    stderr
      .split("\n")
      .map((line) => line.replace(/^Error:\s*/, "").trim())
      .findLast((line) => line.length > 0)
      ?.slice(0, 300) ?? "Not signed in.";
  return hasGatewayUrl
    ? `LiteLLM: ${reason}`
    : `LiteLLM: ${reason} Set LITELLM_PROXY_URL to your gateway URL.`;
};

/**
 * The redirect target is `lite`'s own loopback listener, so a callback pasted from
 * another device is only forwarded when it targets that listener.
 */
export const liteLLMCallbackTarget = (
  authorizationUrl: string,
  callbackUrl: string,
): string | undefined => {
  try {
    const redirect = new URL(new URL(authorizationUrl).searchParams.get("redirect_uri") ?? "");
    const callback = new URL(callbackUrl.trim());
    const loopback = (host: string) => host === "127.0.0.1" || host === "localhost";
    if (
      redirect.protocol !== "http:" ||
      callback.protocol !== "http:" ||
      !loopback(redirect.hostname) ||
      !loopback(callback.hostname) ||
      redirect.port !== callback.port ||
      redirect.pathname !== callback.pathname
    )
      return undefined;
    return `${redirect.origin}${callback.pathname}${callback.search}`;
  } catch {
    return undefined;
  }
};

const modelListKey = (models: ReadonlyArray<string>) => [...models].sort().join("\n");

const mergeGatewayModels = (
  current: ReadonlyArray<ServerProviderModel>,
  gatewayIds: ReadonlyArray<string>,
  capabilities: ModelCapabilities | null,
  catalogSlug: (gatewayId: string) => string,
): ReadonlyArray<ServerProviderModel> => {
  const known = new Map(current.map((model) => [model.slug, model]));
  const byName = new Map<string, ServerProviderModel>();
  for (const model of current) {
    if (model.isCustom) continue;
    for (const name of [model.slug, model.name, ...(model.aliases ?? [])]) {
      if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), model);
    }
  }
  const gateway = gatewayIds.map(
    (id) =>
      known.get(id) ?? {
        slug: id,
        name: id,
        isCustom: false,
        capabilities: byName.get(catalogSlug(id).toLowerCase())?.capabilities ?? capabilities,
      },
  );
  const listed = new Set(gatewayIds);
  return [...gateway, ...current.filter((model) => model.isCustom && !listed.has(model.slug))];
};

const markGatewayModels = (
  models: ReadonlyArray<ServerProviderModel>,
  gatewayIds: ReadonlyArray<string> | undefined,
  listedModelGatewayId: (slug: string) => string | undefined,
): ReadonlyArray<ServerProviderModel> => {
  if (gatewayIds === undefined) return models;
  const served = new Set(gatewayIds);
  return models.map((model) => {
    const gatewayId = listedModelGatewayId(model.slug);
    return gatewayId !== undefined && served.has(gatewayId)
      ? { ...model, gateway: "litellm" as const }
      : model;
  });
};

/**
 * `gatewayModelCapabilities` is `undefined` for harnesses that list the models
 * `lite` syncs into them; otherwise the gateway's list replaces the catalog.
 */
export const applyLiteLLMStatus = (
  snapshot: ServerProvider,
  status: LiteLLMStatus,
  gatewayModelCapabilities: ModelCapabilities | null | undefined,
  gatewayModelSlug: (gatewayId: string) => string = (gatewayId) => gatewayId,
  listedModelGatewayId: (slug: string) => string | undefined = (slug) => slug,
): ServerProvider => {
  const authenticated = status.auth.status === "authenticated";
  const ownsCatalog = gatewayModelCapabilities !== undefined;
  const models = ownsCatalog
    ? mergeGatewayModels(
        snapshot.models,
        status.models ?? [],
        gatewayModelCapabilities,
        gatewayModelSlug,
      )
    : snapshot.models;
  const base: ServerProvider = {
    ...snapshot,
    usageLimits:
      status.usage?.limits ??
      makeUnavailableUsageLimits({
        checkedAt: snapshot.checkedAt,
        reason: "probeFailed",
        message: "LiteLLM budget is unavailable.",
      }),
    setup: { ...snapshot.setup, canAuthenticate: true, canInstall: false },
    auth: { status: authenticated ? "authenticated" : "unauthenticated", label: "LiteLLM SSO" },
    models: markGatewayModels(models, status.models, listedModelGatewayId),
  };
  if (status.auth.status !== "authenticated" || !snapshot.enabled)
    return status.auth.status === "authenticated" || !snapshot.enabled
      ? base
      : { ...base, status: "error", message: status.auth.message };
  // The bundled catalog names models the gateway may not serve.
  if (ownsCatalog && status.models === undefined)
    return { ...base, status: "error", message: "LiteLLM: Could not list the gateway's models." };
  // The harness's own account check knows nothing about the gateway key.
  if (snapshot.auth.status !== "unauthenticated" || !snapshot.installed) return base;
  const { message: _message, ...rest } = base;
  return { ...rest, status: "ready" };
};

const runLite = Effect.fn("LiteLLM.runLite")(function* (
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  return yield* spawnAndCollect("lite", ChildProcess.make("lite", [...args], { env: environment }));
});

/** The gateway URL and the live key `lite` holds for it; the key never leaves the server. */
export const readLiteLLMGatewayKey = Effect.fn("LiteLLM.readGatewayKey")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const baseUrl = environment.LITELLM_PROXY_URL?.trim();
  if (!baseUrl) return Option.none();
  const token = yield* runLite(["auth", "print-token"], environment).pipe(Effect.option);
  const key = Option.isSome(token) && token.value.code === 0 ? token.value.stdout.trim() : "";
  return key ? Option.some({ baseUrl, token: key }) : Option.none();
});

const checkStatus = Effect.fn("LiteLLM.checkStatus")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  LiteLLMStatus,
  never,
  ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> {
  const hasGatewayUrl = Boolean(environment.LITELLM_PROXY_URL?.trim());
  const version = yield* runLite(["version"], environment).pipe(Effect.option);
  if (Option.isNone(version))
    return { auth: { status: "unavailable", message: `LiteLLM CLI not found. ${INSTALL_HINT}` } };
  const cliVersion = parseLiteLLMCliVersion(version.value.stdout);
  if (cliVersion && compareSemverVersions(cliVersion, MINIMUM_LITELLM_CLI_VERSION) < 0)
    return {
      auth: {
        status: "unavailable",
        message: `LiteLLM CLI ${cliVersion} is too old. Update it to ${MINIMUM_LITELLM_CLI_VERSION} or later.`,
      },
    };
  // The key stays on the server and is used only for this gateway probe.
  const token = yield* runLite(["auth", "print-token"], environment).pipe(Effect.option);
  if (Option.isNone(token) || token.value.code !== 0)
    return {
      auth: {
        status: "unauthenticated",
        message: liteLLMSignedOutMessage(
          Option.isSome(token) ? token.value.stderr : "",
          hasGatewayUrl,
        ),
      },
    };
  const models = yield* runLite(["models", "list", "--format", "json"], environment).pipe(
    Effect.map((result) => (result.code === 0 ? parseLiteLLMModelIds(result.stdout) : undefined)),
    Effect.orElseSucceed(() => undefined),
  );
  const usage = hasGatewayUrl
    ? yield* readLiteLLMUsage(
        environment.LITELLM_PROXY_URL!.trim(),
        token.value.stdout.trim(),
        DateTime.formatIso(yield* DateTime.now),
      )
    : undefined;
  return { auth: { status: "authenticated" }, models, ...(usage ? { usage } : {}) };
});

export interface LiteLLMLauncherSpec<Config> {
  readonly harness: LiteLLMHarness;
  /** Points the driver at the shim and at an instance-owned home that `lite` may write to. */
  readonly configure: (
    config: Config,
    launch: {
      readonly binaryPath: string;
      readonly homeDir: string;
      /** The environment the harness process starts with. */
      readonly environment: NodeJS.ProcessEnv;
    },
  ) => Effect.Effect<Config, string>;
  /** Set when T3 owns the model catalog (Claude); other harnesses list what `lite` syncs. */
  readonly gatewayModelCapabilities?: ModelCapabilities | null;
  /** Maps a gateway model ID to a catalog slug or alias so it keeps catalog capabilities. */
  readonly gatewayModelSlug?: (gatewayId: string) => string;
  /** The gateway model ID behind a listed slug, if any; absent means the slug is the ID. */
  readonly listedModelGatewayId?: (slug: string) => string | undefined;
  /** Aliases the harness resolves to a listed model; exact slugs always count. */
  readonly servesModel?: (model: ServerProviderModel, requested: string) => boolean;
}

export type LiteLLMLauncherEnv =
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | SecureRandom.SecureRandom;

const makeLiteLLMAuth = Effect.fn("LiteLLM.makeAuth")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChange: Effect.Effect<ServerProvider>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation, detail });
  return yield* ProviderAuthFlow.make({
    instanceId: input.instanceId,
    // One `lite` login per OS user, shared by every LiteLLM instance.
    credentialBinding: { owner: "provider", key: "litellm" },
    methods: Effect.succeed([
      {
        id: "sso",
        name: "LiteLLM SSO",
        description: "Sign in through your gateway's SSO in the browser.",
        type: "agent",
      },
    ]),
    defaultMethodId: "sso",
    timeoutMs: LOGIN_TIMEOUT_MS,
    authenticate: Effect.fn("LiteLLM.authenticate")(function* (_methodId, context) {
      const exited = yield* Deferred.make<number>();
      // `BROWSER=true` stops `lite` opening a browser on the server host; the
      // client opens the link, so remote clients can sign in too.
      const child = yield* spawner
        .spawn(
          ChildProcess.make("lite", ["login", "--pkce"], {
            env: { ...input.environment, BROWSER: "true" },
          }),
        )
        .pipe(Effect.mapError(() => failure("start", `LiteLLM CLI not found. ${INSTALL_HINT}`)));
      yield* child.exitCode.pipe(
        Effect.flatMap((code) => Deferred.succeed(exited, Number(code))),
        Effect.catch(() => Deferred.succeed(exited, 1)),
        Effect.forkScoped,
      );
      const stderr = yield* Ref.make("");
      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Ref.update(stderr, (text) => (text + chunk).slice(-4_096))),
        Effect.ignore,
        Effect.forkScoped,
      );
      let stdout = "";
      let announced = false;
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => {
          stdout = (stdout + chunk).slice(-16_384);
          const url = announced ? undefined : parseLiteLLMLoginUrl(stdout);
          if (!url) return Effect.void;
          announced = true;
          return context.setInteraction(
            { type: "browser", id: "sso", url, requiresConsent: false, acceptsCallback: true },
            undefined,
            (callbackUrl) => {
              const target = liteLLMCallbackTarget(url, callbackUrl);
              return target === undefined
                ? Effect.fail(
                    failure("complete", "That is not the final localhost page of this sign-in."),
                  )
                : httpClient.get(target).pipe(
                    Effect.asVoid,
                    Effect.mapError(() =>
                      failure("complete", "The LiteLLM sign-in is no longer waiting. Start again."),
                    ),
                  );
            },
          );
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
      if ((yield* Deferred.await(exited)) !== 0) {
        const message = liteLLMSignedOutMessage(
          yield* Ref.get(stderr),
          Boolean(input.environment.LITELLM_PROXY_URL?.trim()),
        );
        return yield* failure("start", message);
      }
      yield* context.verifying;
      const token = yield* runLite(["auth", "print-token"], input.environment).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.option,
      );
      if (Option.isNone(token) || token.value.code !== 0)
        return yield* failure("verify", "LiteLLM did not store a key. Start again.");
      yield* input.onChange;
    }, liteLLMAuthGate.withPermit),
    logout: liteLLMAuthGate.withPermit(
      Effect.gen(function* () {
        const { code } = yield* runLite(["logout"], input.environment).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(() => failure("logout", `LiteLLM CLI not found. ${INSTALL_HINT}`)),
        );
        // lite can exit successfully even when it could not clear its credential store.
        if (code !== 0 || (yield* input.onChange).auth.status === "authenticated")
          return yield* failure("logout", "LiteLLM could not sign out. Try again.");
      }),
    ),
  });
});

const wrapSnapshot = (
  inner: ManagedServerProvider,
  status: Effect.Effect<LiteLLMStatus>,
  freshStatus: Effect.Effect<LiteLLMStatus>,
  apply: (snapshot: ServerProvider, status: LiteLLMStatus) => ServerProvider,
): ManagedServerProvider => ({
  ...inner,
  getSnapshot: Effect.zipWith(inner.getSnapshot, status, apply),
  refresh: Effect.zipWith(inner.refresh, freshStatus, apply),
  streamChanges: inner.streamChanges.pipe(
    Stream.mapEffect((snapshot) => status.pipe(Effect.map((current) => apply(snapshot, current)))),
  ),
});

const servesRequestedModel = (
  models: ReadonlyArray<ServerProviderModel>,
  requested: string,
  servesModel: LiteLLMLauncherSpec<unknown>["servesModel"],
) => models.some((model) => model.slug === requested || servesModel?.(model, requested) === true);

// Settings default to direct-provider model names that a gateway may not serve.
const withGatewayModels = (
  textGeneration: ProviderTextGeneration,
  snapshot: ManagedServerProvider,
  servesModel: LiteLLMLauncherSpec<unknown>["servesModel"],
): ProviderTextGeneration => {
  const onGatewayModel =
    <I extends { readonly modelSelection: ModelSelection }, A, E>(
      run: (input: I) => Effect.Effect<A, E>,
    ) =>
    (input: I) =>
      snapshot.getSnapshot.pipe(
        Effect.flatMap(({ models }) => {
          const listed = servesRequestedModel(models, input.modelSelection.model, servesModel);
          const fallback = models[0];
          return run(
            listed || fallback === undefined
              ? input
              : { ...input, modelSelection: { ...input.modelSelection, model: fallback.slug } },
          );
        }),
      );
  return {
    generateTranscriptionPostProcessing: onGatewayModel(
      textGeneration.generateTranscriptionPostProcessing,
    ),
    generateCommitMessage: onGatewayModel(textGeneration.generateCommitMessage),
    generatePrContent: onGatewayModel(textGeneration.generatePrContent),
    generateBranchName: onGatewayModel(textGeneration.generateBranchName),
    generateThreadTitle: onGatewayModel(textGeneration.generateThreadTitle),
    generateReviewGuide: onGatewayModel(textGeneration.generateReviewGuide),
  };
};

/** The harness home a LiteLLM instance gets when its config names none. */
export const liteLLMHomeDir = (path: Path.Path, stateDir: string, instanceId: string) =>
  path.join(stateDir, "litellm", instanceId, "home");

/**
 * Adds a `litellm` launcher to a driver. The variant points its `binaryPath`
 * at a per-instance shim and overlays the gateway sign-in on its snapshot.
 */
export const withLiteLLMLauncher = <Config, R, UsageR>(
  driver: ProviderDriver<Config, R, UsageR>,
  spec: LiteLLMLauncherSpec<Config>,
): ProviderDriver<Config, R | LiteLLMLauncherEnv, UsageR> => {
  const create = Effect.fn("LiteLLM.create")(function* (input: ProviderDriverCreateInput<Config>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const fail = (detail: string, cause?: unknown) =>
      new ProviderDriverError({
        driver: driver.driverKind,
        instanceId: input.instanceId,
        detail,
        cause,
      });
    const platform = yield* HostProcess.Platform;
    if (platform === "win32")
      return yield* fail("The LiteLLM launcher is not supported on Windows yet.");

    const instanceDir = path.join(host.paths.stateDir, "litellm", input.instanceId);
    const binaryPath = path.join(instanceDir, "bin", spec.harness);
    const homeDir = liteLLMHomeDir(path, host.paths.stateDir, input.instanceId);
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(path.dirname(binaryPath), { recursive: true });
      yield* fileSystem.makeDirectory(homeDir, { recursive: true });
      yield* fileSystem.writeFileString(binaryPath, liteLLMShimScript(spec.harness));
      yield* fileSystem.chmod(binaryPath, 0o755);
      if (spec.harness === "opencode")
        yield* fileSystem.writeFileString(
          path.join(path.dirname(binaryPath), OPENCODE_TAGS_CONFIG),
          openCodeTagsConfig,
        );
    }).pipe(Effect.mapError((cause) => fail("Could not write the LiteLLM launcher.", cause)));

    const processEnv = yield* mergeProviderInstanceEnvironment(input.environment);
    const resolveExecutable = yield* SpawnExecutableResolution;
    const gatewayUrl = processEnv.LITELLM_PROXY_URL?.trim().replace(/\/+$/, "");
    const claudeLite =
      spec.harness === "claude" && gatewayUrl && !processEnv.LITELLM_PROXY_API_KEY?.trim()
        ? yield* Effect.promise(async () => resolveExecutable("lite", platform, processEnv)).pipe(
            Effect.map((resolved) => (resolved === undefined ? undefined : path.resolve(resolved))),
          )
        : undefined;
    const config = yield* spec
      .configure(input.config, { binaryPath, homeDir, environment: processEnv })
      .pipe(Effect.mapError((detail) => fail(detail)));

    const scope = yield* Scope.Scope;
    const innerSnapshot = yield* Deferred.make<ManagedServerProvider>();
    const cached = yield* Ref.make<
      { readonly status: LiteLLMStatus; readonly checkedAt: number } | undefined
    >(undefined);
    const freshStatus = Effect.gen(function* () {
      const checkedAt = yield* Clock.currentTimeMillis;
      const next = yield* checkStatus(processEnv).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const previous = yield* Ref.getAndSet(cached, { status: next, checkedAt });
      // Harnesses list the models `lite` synced at spawn, so a new gateway list needs a new probe.
      if (
        previous?.status.models !== undefined &&
        next.models !== undefined &&
        modelListKey(previous.status.models) !== modelListKey(next.models)
      )
        yield* Deferred.await(innerSnapshot).pipe(
          Effect.flatMap((inner) => inner.refresh),
          Effect.forkIn(scope),
        );
      return next;
    });
    const status = Effect.gen(function* () {
      const current = yield* Ref.get(cached);
      if (current && (yield* Clock.currentTimeMillis) - current.checkedAt < STATUS_TTL_MS)
        return current.status;
      return yield* freshStatus;
    });
    const tokenPath = path.join(
      processEnv.HOME ?? (yield* HostProcess.HomeDirectory),
      ".litellm",
      "token.json",
    );
    const tokenMetadata = fileSystem.readFileString(tokenPath).pipe(
      Effect.map((json) => Option.getOrUndefined(decodeTokenMetadata(json))),
      Effect.orElseSucceed(() => undefined),
    );
    const keyExpiry = tokenMetadata.pipe(Effect.map((metadata) => metadata?.expires_at));
    // The Claude helper renews inside the running process. The other launchers
    // keep a startup key, so renew it before starting the next process.
    const launchGeneration = Effect.gen(function* () {
      if (claudeLite) {
        const { models } = yield* status;
        return models === undefined ? undefined : modelListKey(models);
      }
      const expiry = yield* keyExpiry;
      if (expiry === undefined) return undefined;
      if (expiry * 1_000 - (yield* Clock.currentTimeMillis) <= LITE_RENEWAL_WINDOW_MS) {
        const renewed = yield* runLite(["auth", "print-token"], processEnv).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.map((result) => result.code === 0),
          Effect.orElseSucceed(() => false),
        );
        // Publish the sign-out now, so the thread shows the sign-in notice.
        if (!renewed) {
          yield* freshStatus.pipe(
            Effect.andThen(Deferred.await(innerSnapshot)),
            Effect.flatMap((inner) => inner.refresh),
            Effect.forkIn(scope),
          );
          return undefined;
        }
      }
      const renewedExpiry = yield* keyExpiry;
      const { models } = yield* status;
      return renewedExpiry === undefined || models === undefined
        ? undefined
        : `${renewedExpiry}:${modelListKey(models)}`;
    });

    const repositoryTags = new Map<string, string>();
    const repositoryTag = Effect.fn("LiteLLM.repositoryTag")(function* (cwd: string) {
      const known = repositoryTags.get(cwd);
      if (known !== undefined) return known;
      const git = (args: ReadonlyArray<string>) =>
        spawnAndCollect("git", ChildProcess.make("git", ["-C", cwd, ...args])).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        );
      const remote = parseGitRemoteRepository(yield* git(["remote", "get-url", "origin"]));
      // A worktree's folder is not the repository's; the shared git dir sits in the main checkout.
      const commonDir =
        remote === null
          ? yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
          : "";
      const tag =
        remote?.path.split("/").at(-1) ??
        (commonDir === "" ? path.basename(cwd) : path.basename(path.dirname(commonDir)));
      repositoryTags.set(cwd, tag);
      return tag;
    });
    const withLaunchEnvironment = Effect.fn("LiteLLM.withLaunchEnvironment")(function* (
      policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    ) {
      const setting = yield* host.settings.get.pipe(
        Effect.map((settings) => settings.liteLLMDefaultRequestTag),
        Effect.orElseSucceed(() => ({ mode: "repo" as const, custom: "" })),
      );
      const repoTag =
        setting.mode === "repo" && policy.cwd !== null
          ? requestTagFromName("repo:", yield* repositoryTag(policy.cwd))
          : undefined;
      const defaultTags =
        setting.mode === "custom"
          ? parseLiteLLMRequestTags(setting.custom)
          : repoTag === undefined
            ? []
            : [repoTag];
      const threadTags = (policy.requestTags ?? []).map((tag) =>
        (isCategorizedLiteLLMRequestTag(tag) ? tag : `${PROJECT_TAG_PREFIX}${tag}`).slice(
          0,
          REQUEST_TAG_MAX_CHARS,
        ),
      );
      const configuredTags = [...threadTags, ...defaultTags];
      const projectTag =
        setting.mode !== "off" && !configuredTags.some((tag) => tag.startsWith(PROJECT_TAG_PREFIX))
          ? requestTagFromName(PROJECT_TAG_PREFIX, policy.requestTagContext?.projectTitle ?? "")
          : undefined;
      const configuredJiraTags = new Set(
        configuredTags.filter((tag) => tag.startsWith("jira:")).map((tag) => tag.toUpperCase()),
      );
      const jiraTags =
        setting.mode === "off"
          ? []
          : (policy.requestTagContext?.jiraIssueKeys ?? [])
              .map((key) => key.trim().toUpperCase())
              .filter((key) => JIRA_KEY_PATTERN.test(key))
              .map((key) => `jira:${key}`)
              .filter(
                (tag) =>
                  tag.length <= REQUEST_TAG_MAX_CHARS && !configuredJiraTags.has(tag.toUpperCase()),
              );
      const tags = [
        ...new Set([
          ...configuredTags,
          ...jiraTags,
          ...(projectTag === undefined ? [] : [projectTag]),
        ]),
      ];
      return tags.length === 0 && !claudeLite
        ? policy
        : {
            ...policy,
            launchEnvironment: {
              ...policy.launchEnvironment,
              ...(tags.length === 0 ? {} : { [LITELLM_REQUEST_TAGS_ENV]: tags.join(",") }),
              ...(claudeLite ? { [CLAUDE_LITE_EXECUTABLE_ENV]: claudeLite } : {}),
            },
          };
    });

    const instance = yield* driver.create({ ...input, config, launchGeneration });
    yield* Deferred.succeed(innerSnapshot, instance.snapshot);
    const snapshot = wrapSnapshot(instance.snapshot, status, freshStatus, (current, liteStatus) =>
      applyLiteLLMStatus(
        current,
        liteStatus,
        spec.gatewayModelCapabilities,
        spec.gatewayModelSlug,
        spec.listedModelGatewayId,
      ),
    );
    const auth = yield* makeLiteLLMAuth({
      instanceId: input.instanceId,
      environment: processEnv,
      onChange: snapshot.refresh,
    });
    if (input.enabled && claudeLite && gatewayUrl) {
      const renewIdleLogin = liteLLMAuthGate.withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const metadata = yield* tokenMetadata;
          if (
            !metadata?.token_endpoint ||
            metadata.base_url !== gatewayUrl ||
            metadata.expires_at === undefined ||
            metadata.expires_at * 1_000 - (yield* Clock.currentTimeMillis) > LITE_RENEWAL_WINDOW_MS
          )
            return;
          // Let lite save the replacement refresh token before closing the instance scope.
          yield* spawner
            .spawn(
              ChildProcess.make(claudeLite, ["--base-url", gatewayUrl, "auth", "print-token"], {
                env: processEnv,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.flatMap((child) => child.exitCode),
              Effect.scoped,
              Effect.uninterruptible,
              Effect.ignore,
            );
        }),
      );
      yield* (host.awaitServerReady ?? Effect.void).pipe(
        Effect.andThen(
          Effect.forever(renewIdleLogin.pipe(Effect.andThen(Effect.sleep("5 minutes")))),
        ),
        Effect.forkScoped,
      );
    }
    const adapter = instance.orchestrationAdapter;
    const perThreadSessions = (capabilities: OrchestrationV2ProviderCapabilities) => ({
      ...capabilities,
      sessions: { ...capabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
    });
    return {
      ...instance,
      snapshot,
      auth,
      invalidateCaches: Ref.set(cached, undefined).pipe(
        Effect.andThen(instance.invalidateCaches ?? Effect.void),
      ),
      textGeneration: withGatewayModels(instance.textGeneration, snapshot, spec.servesModel),
      orchestrationAdapter: {
        ...adapter,
        launchGeneration,
        launchTags: (policy) =>
          withLaunchEnvironment(policy).pipe(
            Effect.map(
              ({ launchEnvironment }) => launchEnvironment?.[LITELLM_REQUEST_TAGS_ENV] ?? "",
            ),
          ),
        // New threads get their own session, so a new thread never inherits an old
        // key or model list. Threads already on a shared session keep sharing it.
        getCapabilities: () => adapter.getCapabilities().pipe(Effect.map(perThreadSessions)),
        openSession: Effect.fn("LiteLLM.openSession")(function* (session) {
          const current = yield* status;
          if (current.auth.status !== "authenticated")
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: adapter.driver,
              providerSessionId: session.providerSessionId,
              cause: new LiteLLMGatewayError({
                detail: `${current.auth.message} Sign in again in Settings > Providers.`,
              }),
            });
          const launchPolicy = yield* withLaunchEnvironment(session.runtimePolicy);
          const initialTagHeader = launchPolicy.launchEnvironment?.[LITELLM_REQUEST_TAGS_ENV];
          const initialTags = initialTagHeader ? initialTagHeader.split(",") : [];
          const runtime = yield* adapter.openSession({
            ...session,
            runtimePolicy: launchPolicy,
          });
          // Claude can open its process during a turn. Keep the session's tags until replacement.
          const withSessionEnvironment = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => ({
            ...turn,
            runtimePolicy: {
              ...turn.runtimePolicy,
              launchEnvironment: {
                ...turn.runtimePolicy.launchEnvironment,
                ...launchPolicy.launchEnvironment,
              },
            },
          });
          const priceEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
            if (event.type !== "provider_turn.updated" || !event.providerTurn.turnTokenUsage)
              return Effect.succeed(event);
            const usage = event.providerTurn.turnTokenUsage;
            return Ref.get(cached).pipe(
              Effect.map((latest) => {
                const rates = latest?.status.usage?.rates;
                const reportedModel = usage.models?.length === 1 ? usage.models[0] : undefined;
                const gatewayModel =
                  reportedModel === undefined
                    ? undefined
                    : spec.listedModelGatewayId
                      ? spec.listedModelGatewayId(reportedModel)
                      : reportedModel;
                const proxyCostUsd =
                  rates && gatewayModel !== undefined
                    ? priceLiteLLMTurn({ ...usage, models: [gatewayModel] }, rates)
                    : undefined;
                return {
                  ...event,
                  providerTurn: {
                    ...event.providerTurn,
                    turnTokenUsage: {
                      ...usage,
                      proxyRequestTags: initialTags,
                      ...(proxyCostUsd === undefined ? {} : { proxyCostUsd }),
                    },
                  },
                };
              }),
            );
          };
          const compactThread = runtime.compactThread;
          return {
            ...runtime,
            openedRequestTags: initialTagHeader ?? "",
            events: runtime.events.pipe(Stream.mapEffect(priceEvent)),
            ...(runtime.subscribeEvents
              ? {
                  subscribeEvents: runtime.subscribeEvents.pipe(
                    Effect.map((subscription) => ({
                      ...subscription,
                      events: subscription.events.pipe(Stream.mapEffect(priceEvent)),
                    })),
                  ),
                }
              : {}),
            ...(compactThread === undefined
              ? {}
              : { compactThread: (turn) => compactThread(withSessionEnvironment(turn)) }),
            startTurn: (turn) =>
              snapshot.getSnapshot.pipe(
                Effect.flatMap(({ models }) =>
                  models.length === 0 ||
                  servesRequestedModel(models, turn.modelSelection.model, spec.servesModel)
                    ? runtime.startTurn(withSessionEnvironment(turn))
                    : new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: adapter.driver,
                        threadId: turn.threadId,
                        providerThreadId: turn.providerThread.id,
                        runId: turn.runId,
                        cause: new LiteLLMGatewayError({
                          detail: `The LiteLLM gateway no longer serves ${turn.modelSelection.model}. Select another model.`,
                        }),
                      }),
                ),
              ),
          } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
        }),
      },
    } satisfies ProviderInstance;
  });
  return { ...driver, launchers: { ...driver.launchers, litellm: { create } } };
};
