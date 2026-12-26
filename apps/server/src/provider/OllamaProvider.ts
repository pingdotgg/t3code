import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ClaudeSettings, OllamaSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const OLLAMA_CLOUD_BASE_URL = "https://ollama.com";
export const OLLAMA_LOCAL_DEFAULT_BASE_URL = "http://localhost:11434";
const OLLAMA_CLOUD_TAGS_URL = `${OLLAMA_CLOUD_BASE_URL}/api/tags`;

const CLAUDE_VERSION_CHECK_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
const OLLAMA_CLOUD_PROBE_TIMEOUT = "8 seconds";
const OLLAMA_LOCAL_PROBE_TIMEOUT = "5 seconds";

const DEFAULT_OLLAMA_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const OLLAMA_PRESENTATION = {
  displayName: "Ollama",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

// Strip host Anthropic/Claude session state so Ollama never reads ~/.claude or stock Claude auth.
const STRIPPED_HOST_ENV_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDECODE",
  "ELECTRON_RUN_AS_NODE",
] as const;

interface ResolvedOllamaEndpoint {
  readonly baseUrl: string;
  readonly origin: string;
  readonly tagsUrl: string;
  readonly meUrl: string;
}

interface OllamaAccount {
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly plan?: string | undefined;
}

export function resolveOllamaApiKey(settings: Pick<OllamaSettings, "apiKey">): string {
  return typeof settings.apiKey === "string" ? settings.apiKey.trim() : "";
}

export function toLocalOllamaCloudSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) return "";
  if (trimmed.endsWith(":cloud") || trimmed.endsWith("-cloud")) return trimmed;
  return trimmed.includes(":") ? `${trimmed}-cloud` : `${trimmed}:cloud`;
}

export function resolveOllamaEndpoint(
  settings: Pick<OllamaSettings, "mode" | "baseUrl">,
):
  | { readonly ok: true; readonly endpoint: ResolvedOllamaEndpoint }
  | { readonly ok: false; readonly message: string } {
  const raw =
    settings.mode === "cloud"
      ? OLLAMA_CLOUD_BASE_URL
      : settings.baseUrl.trim() || OLLAMA_LOCAL_DEFAULT_BASE_URL;
  const parsed = URL.parse(raw);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return {
      ok: false,
      message: "Enter a valid http:// or https:// Ollama server URL in Settings → Providers.",
    };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      ok: false,
      message: "Ollama server URL must not include credentials, query parameters, or fragments.",
    };
  }
  // Claude Code appends /v1/messages and Ollama serves /api/* at the server root.
  const normalizedPath = parsed.pathname.replace(/\/+$/, "").replace(/(?:\/v1|\/api)$/i, "");
  const baseUrl = `${parsed.origin}${normalizedPath}`;
  return {
    ok: true,
    endpoint: {
      baseUrl,
      origin: parsed.origin,
      tagsUrl: `${baseUrl}/api/tags`,
      meUrl: `${baseUrl}/api/me`,
    },
  };
}

export const buildOllamaClaudeEnvironment = Effect.fn(
  "OllamaProvider.buildOllamaClaudeEnvironment",
)(function* (input: {
  readonly configDir: string;
  readonly endpointBaseUrl: string;
  readonly mode: OllamaSettings["mode"];
  readonly apiKey: string;
  readonly instanceEnvironment: ProviderInstanceEnvironment | undefined;
  readonly hostEnvironment: NodeJS.ProcessEnv;
}): Effect.fn.Return<NodeJS.ProcessEnv> {
  const strippedHost: NodeJS.ProcessEnv = { ...input.hostEnvironment };
  for (const key of STRIPPED_HOST_ENV_VARIABLES) {
    delete strippedHost[key];
  }
  const merged = yield* mergeProviderInstanceEnvironment(input.instanceEnvironment, strippedHost);
  const authToken =
    input.mode === "cloud" ? input.apiKey : merged.ANTHROPIC_AUTH_TOKEN?.trim() || "ollama";
  return {
    ...merged,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    CLAUDE_CONFIG_DIR: input.configDir,
    ANTHROPIC_BASE_URL: input.endpointBaseUrl,
    ANTHROPIC_AUTH_TOKEN: authToken,
    // Claude Code requires an empty API key so it uses ANTHROPIC_AUTH_TOKEN against Ollama.
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
});

export function ollamaHarnessClaudeSettings(
  settings: OllamaSettings,
  configDir: string,
): ClaudeSettings {
  return {
    enabled: settings.enabled,
    binaryPath: settings.binaryPath || "claude",
    homePath: configDir,
    customModels: settings.customModels,
    launchArgs: "",
    autoCompactWindow: "",
    idleCompaction: "off",
  };
}

const OllamaTagModel = Schema.Struct({
  name: Schema.String,
  model: Schema.optional(Schema.String),
  remote_model: Schema.optional(Schema.String),
});
const OllamaTagsResponse = Schema.Struct({
  models: Schema.optional(Schema.Array(OllamaTagModel)),
});
const decodeOllamaTagsResponse = Schema.decodeUnknownEffect(OllamaTagsResponse);

// Local Ollama returns lowercase fields from POST /api/me; ollama.com returns PascalCase.
const OllamaMeResponse = Schema.Struct({
  id: Schema.optional(Schema.String),
  ID: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  Email: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  Name: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.String),
  Plan: Schema.optional(Schema.String),
});
const decodeOllamaMeResponse = Schema.decodeUnknownEffect(OllamaMeResponse);

function parseOllamaAccount(decoded: typeof OllamaMeResponse.Type): OllamaAccount | undefined {
  const id = (decoded.id ?? decoded.ID)?.trim() || undefined;
  const email = (decoded.email ?? decoded.Email)?.trim() || undefined;
  const name = (decoded.name ?? decoded.Name)?.trim() || undefined;
  const plan = (decoded.plan ?? decoded.Plan)?.trim() || undefined;
  if (!id && !email && !name) return undefined;
  return {
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(plan ? { plan } : {}),
  };
}

class OllamaProbeError extends Schema.TaggedError<OllamaProbeError>()("OllamaProbeError", {
  reason: Schema.Literals(["unauthorized", "unreachable", "timeout", "http_error", "invalid"]),
  status: Schema.optional(Schema.Number),
  detail: Schema.String,
}) {}

// POST /api/me validates Ollama Cloud Bearer keys (unlike public /api/tags) and detects local app sign-in.
const fetchOllamaAccount = Effect.fn("OllamaProvider.fetchOllamaAccount")(function* (input: {
  readonly meUrl: string;
  readonly apiKey: string;
  readonly mode: OllamaSettings["mode"];
}): Effect.fn.Return<OllamaAccount | undefined, OllamaProbeError, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient;
  let request = HttpClientRequest.post(input.meUrl);
  if (input.apiKey) {
    request = HttpClientRequest.bearerToken(request, input.apiKey);
  }
  const timeout = input.mode === "cloud" ? OLLAMA_CLOUD_PROBE_TIMEOUT : OLLAMA_LOCAL_PROBE_TIMEOUT;
  const response = yield* http.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new OllamaProbeError({
          reason: "unreachable",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
    Effect.timeoutOption(timeout),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new OllamaProbeError({
              reason: "timeout",
              detail: `Timed out querying ${input.meUrl}.`,
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );
  if (response.status === 401 || response.status === 403) {
    return yield* new OllamaProbeError({
      reason: "unauthorized",
      status: response.status,
      detail: `Ollama rejected the API key (HTTP ${response.status}).`,
    });
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* new OllamaProbeError({
      reason: "http_error",
      status: response.status,
      detail: `Ollama returned HTTP ${response.status} from ${input.meUrl}.`,
    });
  }
  const decoded = yield* response.json.pipe(Effect.flatMap(decodeOllamaMeResponse), Effect.option);
  return Option.isSome(decoded) ? parseOllamaAccount(decoded.value) : undefined;
});

interface OllamaTagsResult {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly remoteModels: ReadonlySet<string>;
}

const fetchOllamaTags = Effect.fn("OllamaProvider.fetchOllamaTags")(function* (input: {
  readonly tagsUrl: string;
  readonly apiKey: string;
  readonly mode: OllamaSettings["mode"];
}): Effect.fn.Return<OllamaTagsResult, OllamaProbeError, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient;
  let request = HttpClientRequest.get(input.tagsUrl);
  if (input.apiKey) {
    request = HttpClientRequest.bearerToken(request, input.apiKey);
  }
  const timeout = input.mode === "cloud" ? OLLAMA_CLOUD_PROBE_TIMEOUT : OLLAMA_LOCAL_PROBE_TIMEOUT;
  const response = yield* http.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new OllamaProbeError({
          reason: "unreachable",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
    Effect.timeoutOption(timeout),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new OllamaProbeError({
              reason: "timeout",
              detail: `Timed out querying ${input.tagsUrl}.`,
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );

  if (response.status === 401 || response.status === 403) {
    return yield* new OllamaProbeError({
      reason: "unauthorized",
      status: response.status,
      detail: `Ollama rejected the API key (HTTP ${response.status}).`,
    });
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* new OllamaProbeError({
      reason: "http_error",
      status: response.status,
      detail: `Ollama returned HTTP ${response.status} from ${input.tagsUrl}.`,
    });
  }

  const body = yield* response.json.pipe(
    Effect.mapError(
      (cause) =>
        new OllamaProbeError({
          reason: "invalid",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  );
  const decoded = yield* decodeOllamaTagsResponse(body).pipe(
    Effect.mapError(
      (cause) =>
        new OllamaProbeError({
          reason: "invalid",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  );

  const seen = new Set<string>();
  const remoteModels = new Set<string>();
  const models: Array<ServerProviderModel> = [];
  for (const entry of decoded.models ?? []) {
    const slug = (entry.model ?? entry.name).trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const remoteModel = entry.remote_model?.trim();
    if (remoteModel) remoteModels.add(remoteModel);
    const label = entry.name.trim() || slug;
    models.push({
      slug,
      name: label,
      isCustom: false,
      capabilities: DEFAULT_OLLAMA_MODEL_CAPABILITIES,
    });
  }
  return {
    models: models.toSorted((left, right) => left.name.localeCompare(right.name)),
    remoteModels,
  };
});

function mergeLocalAndCloudModels(
  local: OllamaTagsResult,
  cloudCatalog: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  if (cloudCatalog.length === 0) return local.models;
  const seenSlugs = new Set(local.models.map((model) => model.slug));
  const merged = [...local.models];
  for (const cloudModel of cloudCatalog) {
    if (local.remoteModels.has(cloudModel.slug)) continue;
    const proxySlug = toLocalOllamaCloudSlug(cloudModel.slug);
    if (!proxySlug || seenSlugs.has(proxySlug)) continue;
    seenSlugs.add(proxySlug);
    merged.push({
      slug: proxySlug,
      name: proxySlug,
      isCustom: false,
      capabilities: DEFAULT_OLLAMA_MODEL_CAPABILITIES,
    });
  }
  return merged.toSorted((left, right) => left.name.localeCompare(right.name));
}

const probeClaudeHarnessVersion = Effect.fn("OllamaProvider.probeClaudeHarnessVersion")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawnCommand = yield* resolveSpawnCommand(binaryPath || "claude", ["--version"], {
    env: environment,
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    env: environment,
    ...(cwd ? { cwd } : {}),
    shell: spawnCommand.shell,
  });
  return yield* spawnAndCollect(binaryPath || "claude", command).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
  );
});

export const makePendingOllamaProvider = Effect.fn("OllamaProvider.makePendingOllamaProvider")(
  function* (settings: OllamaSettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const models = providerModelsFromSettings(
      [],
      settings.customModels,
      DEFAULT_OLLAMA_MODEL_CAPABILITIES,
    );
    return buildServerProvider({
      presentation: OLLAMA_PRESENTATION,
      enabled: settings.enabled,
      checkedAt,
      models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: settings.enabled
          ? "Checking Ollama availability..."
          : "Ollama is disabled in Cue settings.",
      },
    });
  },
);

export const checkOllamaProviderStatus = Effect.fn("OllamaProvider.checkOllamaProviderStatus")(
  function* (
    settings: OllamaSettings,
    environment: NodeJS.ProcessEnv,
    cwd?: string,
  ): Effect.fn.Return<
    ServerProviderDraft,
    never,
    ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const fallbackModels = providerModelsFromSettings(
      [],
      settings.customModels,
      DEFAULT_OLLAMA_MODEL_CAPABILITIES,
    );

    if (!settings.enabled) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: false,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Ollama is disabled in Cue settings.",
        },
      });
    }

    const versionProbe = yield* probeClaudeHarnessVersion(
      settings.binaryPath,
      providerProbeEnvironment(environment),
      cwd,
    ).pipe(
      Effect.timeoutOption(
        resolveProviderProbeTimeoutMs("ollama", CLAUDE_VERSION_CHECK_TIMEOUT_MS, environment),
      ),
      Effect.result,
    );

    if (Result.isFailure(versionProbe)) {
      const installed = !isCommandMissingCause(versionProbe.failure);
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: installed
            ? "Failed to run the Claude CLI harness required for Ollama sessions."
            : "Claude Code CLI (`claude`) is required to run Ollama sessions. Install it or set Claude binary path in Settings → Providers.",
        },
      });
    }

    if (Option.isNone(versionProbe.success)) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Timed out checking the Claude CLI harness for Ollama.",
        },
      });
    }

    const parsedVersion = parseCliVersionResult(versionProbe.success.value);
    if (!parsedVersion) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: "Claude CLI harness is installed but failed to report its version.",
        },
      });
    }

    const resolvedEndpoint = resolveOllamaEndpoint(settings);
    if (!resolvedEndpoint.ok) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: parsedVersion,
          status: "error",
          auth: { status: "unknown" },
          message: resolvedEndpoint.message,
        },
      });
    }

    const apiKey = resolveOllamaApiKey(settings);
    if (settings.mode === "cloud" && apiKey.length === 0) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: parsedVersion,
          status: "error",
          auth: { status: "unauthenticated" },
          message:
            "Add your Ollama Cloud API key in Settings → Providers to connect to ollama.com.",
        },
      });
    }
    if (settings.mode === "cloud" && /\s/.test(apiKey)) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: parsedVersion,
          status: "error",
          auth: { status: "unauthenticated" },
          message:
            "Your Ollama Cloud API key contains spaces or line breaks. Clear and re-paste the raw API key from ollama.com/settings/keys.",
        },
      });
    }

    const endpoint = resolvedEndpoint.endpoint;
    const defaultAuthLabel = settings.mode === "cloud" ? "Ollama Cloud" : "Ollama app";
    const probeResult = yield* (
      settings.mode === "cloud"
        ? Effect.gen(function* () {
            const account = yield* fetchOllamaAccount({
              meUrl: endpoint.meUrl,
              apiKey,
              mode: "cloud",
            });
            const tags = yield* fetchOllamaTags({
              tagsUrl: endpoint.tagsUrl,
              apiKey,
              mode: "cloud",
            });
            return { models: tags.models, account };
          })
        : Effect.gen(function* () {
            const localTags = yield* fetchOllamaTags({
              tagsUrl: endpoint.tagsUrl,
              apiKey: "",
              mode: "local",
            });
            const account = yield* fetchOllamaAccount({
              meUrl: endpoint.meUrl,
              apiKey: "",
              mode: "local",
            }).pipe(Effect.orElseSucceed(() => undefined));
            const cloudModels = account
              ? yield* fetchOllamaTags({
                  tagsUrl: OLLAMA_CLOUD_TAGS_URL,
                  apiKey: "",
                  mode: "local",
                }).pipe(
                  Effect.map((result) => result.models),
                  Effect.orElseSucceed((): ReadonlyArray<ServerProviderModel> => []),
                )
              : [];
            return {
              models: mergeLocalAndCloudModels(localTags, cloudModels),
              account,
            };
          })
    ).pipe(Effect.result);

    if (Result.isFailure(probeResult)) {
      const error = probeResult.failure;
      const isUnauthorized = error.reason === "unauthorized";
      const message = isUnauthorized
        ? "Ollama rejected the API key. Check your Ollama Cloud API key in Settings → Providers."
        : error.reason === "timeout"
          ? `Timed out reaching ${defaultAuthLabel} at ${endpoint.baseUrl}.`
          : settings.mode === "local"
            ? `Couldn't reach Ollama at ${endpoint.baseUrl}. Open the Ollama app (or run \`ollama serve\`) or check the Server URL.`
            : `Couldn't reach Ollama Cloud at ${endpoint.baseUrl}. Check your connection and try again.`;
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: parsedVersion,
          status: "error",
          auth: {
            status: isUnauthorized ? "unauthenticated" : "unknown",
            type: "customEndpoint",
            label: defaultAuthLabel,
            endpoint: endpoint.origin,
          },
          message,
        },
      });
    }

    const { models: discoveredModels, account } = probeResult.success;
    const authLabel =
      settings.mode === "cloud" ? "Ollama Cloud" : account ? "Ollama app" : "Local Ollama";
    const models = providerModelsFromSettings(
      discoveredModels,
      settings.customModels,
      DEFAULT_OLLAMA_MODEL_CAPABILITIES,
    );

    if (models.length === 0) {
      return buildServerProvider({
        presentation: OLLAMA_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: parsedVersion,
          status: "warning",
          auth: {
            status: "authenticated",
            type: "customEndpoint",
            label: authLabel,
            ...(account?.email ? { email: account.email } : {}),
            endpoint: endpoint.origin,
          },
          message:
            settings.mode === "local"
              ? "Connected to Ollama, but no models are available. Sign in to the Ollama app for cloud models, pull one with `ollama pull <model>`, or add a custom model."
              : "Connected to Ollama Cloud, but no models were returned. Add a custom model slug in Settings → Providers.",
        },
      });
    }

    return buildServerProvider({
      presentation: OLLAMA_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "ready",
        auth: {
          status: "authenticated",
          type: "customEndpoint",
          label: authLabel,
          ...(account?.email ? { email: account.email } : {}),
          endpoint: endpoint.origin,
        },
      },
    });
  },
);
