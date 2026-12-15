import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AntigravityAuthMethod,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderSendTurnInput,
  type RuntimeMode,
  type ServerProviderAuthPlan,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityAuthenticateErrorDetail,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  resolveAntigravityAuthenticateMethod,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import packageJson from "../../../package.json" with { type: "json" };
import { TOOL_CALL, TOOL_SEARCH } from "../../mcp/McpToolExposure.ts";
import { ANTIGRAVITY_PLUGIN_MANIFEST_PATHS } from "../Drivers/AntigravitySkills.ts";
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "resolveEagerAuthMethodId"
  | "cancelBehavior"
  | "clientCapabilities"
  | "clientInfo"
  | "onStderr"
  | "resumeMethod"
  | "sessionMeta"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Serve `fs/read_text_file` from T3 instead of the agent's native reader. */
  readonly clientFileReads?: boolean;
  readonly clientCapabilities?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientCapabilities"];
  /** Conversational sessions only; helpers and probes leave the system prompt untouched. */
  readonly sessionSystemPromptAppend?: string;
  /** Client MCP servers whose tools the model sees directly instead of via `call_mcp_tool`. */
  readonly eagerMcpServers?: ReadonlyArray<string>;
  readonly authMethod?: AntigravityAuthMethod;
  /** Servers the profile's own config already loads; agy keeps a session copy as `<name>_<hash>`. */
  readonly profileMcpNames?: ReadonlyArray<string>;
}

function parseAntigravityVersion(version: string | null | undefined) {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;
// `agy acp` 1.5.0 steers a running turn with the next prompt; the 1.4 harness queues it.
const PROMPT_STEERING_RELEASE = [1, 5, 0] as const;
// `agy` 1.5.26 lazy-loads client MCP servers via `call_mcp_tool` unless `_meta` names them eager.
const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;
// `agy` 1.5.30 expands a leading `~` in the user's skills.json; older runtimes keep it relative.
const SKILLS_CONFIG_HOME_RELEASE = [1, 5, 30] as const;

/** False for an unknown version, so an unverified runtime keeps the older resolution. */
export const antigravityExpandsSkillsConfigHome = (version: string | null | undefined) => {
  const parsed = parseAntigravityVersion(version);
  return parsed !== undefined && compareVersions(parsed, SKILLS_CONFIG_HOME_RELEASE) >= 0;
};

export const antigravitySteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
};

/** Whether a runtime that reported its version serves T3 Code, not only allowlisted editors. */
export const antigravityServesT3Code = (version: string) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareVersions(parsed, OPEN_MODEL_ACCESS_RELEASE) >= 0;
};

// `agy login` arrived in 1.5.29. Unlike `agy acp --login`, which keeps the consumer OAuth scopes
// and commits the personal plan (`authMethod=consumer`), it runs the unified sign-in and asks
// which plan to use, Gemini Enterprise included.
const UNIFIED_LOGIN_RELEASE = [1, 5, 29] as const;

/** Whether Google sign-in should run `agy login --no-browser`. An unknown version counts as new. */
export const antigravityUsesUnifiedLogin = (version: string | null | undefined) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareVersions(parsed, UNIFIED_LOGIN_RELEASE) >= 0;
};

const businessTierPattern = /enterprise|business|gcp|workspace|paygo|standard|team/i;
const individualTierPattern =
  /free|individual|personal|consumer|g1|google one|\bpro\b|ultra|plus|legacy/i;

function tierText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 256) : undefined;
}

/**
 * The plan the runtime reports as `_meta.antigravity.tier` (it advertises
 * `agentCapabilities._meta.antigravity.tier`). The runtime fills it from its saved token's
 * `userTier` and `tierDisplayName`.
 */
export function antigravityPlanFromMeta(meta: unknown): ServerProviderAuthPlan | undefined {
  if (!Predicate.isObject(meta) || !Predicate.isObject(meta.antigravity)) return undefined;
  const tier = meta.antigravity.tier;
  if (!Predicate.isObject(tier)) return undefined;
  const id = tierText(tier.userTier) ?? tierText(tier.tierId) ?? tierText(tier.id);
  const name =
    tierText(tier.tierDisplayName) ?? tierText(tier.displayName) ?? tierText(tier.name) ?? id;
  if (name === undefined) return undefined;
  const text = `${id ?? ""} ${name}`;
  return {
    name,
    kind: businessTierPattern.test(text)
      ? "business"
      : individualTierPattern.test(text)
        ? "individual"
        : "unknown",
  };
}

/** The plan from a session start: the `authenticate` reply first, then `session/new`. */
export function antigravityPlanFromStart(
  started: Pick<
    AcpSessionRuntime.AcpSessionRuntimeStartResult,
    "authenticateResult" | "sessionSetupResult"
  >,
): ServerProviderAuthPlan | undefined {
  return (
    antigravityPlanFromMeta(started.authenticateResult?._meta) ??
    antigravityPlanFromMeta(started.sessionSetupResult._meta)
  );
}

export const antigravityAppendsSystemPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const extension = initializeResult.agentCapabilities?._meta?.antigravity;
  return (
    Predicate.isObject(extension) &&
    Predicate.isObject(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
};

export function antigravitySessionMeta(
  initializeResult: EffectAcpSchema.InitializeResponse,
  systemPromptAppend?: string,
  eagerMcpServers: ReadonlyArray<string> = [],
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  const version = parseAntigravityVersion(initializeResult.agentInfo?.version);
  const antigravity = {
    ...(systemPromptAppend !== undefined && antigravityAppendsSystemPrompt(initializeResult)
      ? { systemPrompt: { append: systemPromptAppend } }
      : {}),
    ...(eagerMcpServers.length > 0 &&
    version !== undefined &&
    compareVersions(version, EAGER_MCP_SERVERS_RELEASE) >= 0
      ? { eagerMcpServers: [...eagerMcpServers] }
      : {}),
  };
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  SecureRandom.SecureRandom | Scope.Scope
> {
  const authMethod = input.authMethod ?? "oauth-personal";
  const profileMcpNames = new Set(input.profileMcpNames);
  const withoutProfileMcp = <Options extends AcpSessionRuntime.AcpSessionActivationOptions>(
    options: Options,
  ): Options => {
    const filter = (servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined) =>
      servers?.filter((server) => !("name" in server && profileMcpNames.has(String(server.name))));
    return {
      ...options,
      ...(options.mcpServers === undefined ? {} : { mcpServers: filter(options.mcpServers) }),
      ...(options.acpMcpServers === undefined
        ? {}
        : { acpMcpServers: filter(options.acpMcpServers) }),
      ...(options.httpMcpServers === undefined
        ? {}
        : { httpMcpServers: filter(options.httpMcpServers) }),
    };
  };
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...withoutProfileMcp(input),
      authMethodId: authMethod,
      authenticateEagerly: true,
      resolveEagerAuthMethodId: (initializeResult) => {
        const resolved = resolveAntigravityAuthenticateMethod(
          authMethod,
          initializeResult.authMethods,
        );
        return resolved._tag === "Use"
          ? Effect.succeed(resolved.methodId)
          : Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                detail: resolved.detail,
                cause: { authMethod, authMethods: initializeResult.authMethods },
              }),
            );
      },
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      // agy 1.5.22 advertises no mcpCapabilities but accepts the user's HTTP MCP servers.
      acceptsUnadvertisedHttpMcp: true,
      clientInfo: { name: "t3-code", title: "T3 Code", version: packageJson.version },
      sessionMeta: (initializeResult) =>
        antigravitySessionMeta(
          initializeResult,
          input.sessionSystemPromptAppend,
          input.eagerMcpServers,
        ),
      clientCapabilities: {
        ...input.clientCapabilities,
        // Advertising writes swaps the agent's diff edits for whole-file client_edit_file.
        fs: {
          readTextFile: input.clientFileReads === true,
          writeTextFile: false,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  const nativeRuntime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(context),
  );
  // A runtime that accepts a method in `initialize` can still refuse it; never surface that bare.
  const runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
    ...nativeRuntime,
    start: () =>
      nativeRuntime.start().pipe(
        Effect.mapError((error) => {
          const detail = antigravityAuthenticateErrorDetail(authMethod, error);
          return detail === undefined
            ? error
            : new EffectAcpErrors.AcpTransportError({ detail, cause: error });
        }),
      ),
  };
  if (profileMcpNames.size === 0) return runtime;
  return {
    ...runtime,
    newSession: (options) => runtime.newSession(options && withoutProfileMcp(options)),
    loadSession: (sessionId, options) =>
      runtime.loadSession(sessionId, options && withoutProfileMcp(options)),
    resumeSession: (sessionId, options) =>
      runtime.resumeSession(sessionId, options && withoutProfileMcp(options)),
    forkSession: (sessionId, options, meta) =>
      runtime.forkSession(sessionId, options && withoutProfileMcp(options), meta),
  };
});

export function antigravityPermissionMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "auto_edit";
    case "auto":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/**
 * The agy CLI rejects `yolo` and `auto_edit`, and sessions without native Auto reject `auto`.
 * Those stay in `default`, where it asks before acting and T3 answers from the live runtime
 * policy, so permission changes apply on the next turn without a restart.
 */
export function antigravitySessionMode(
  modeId: string,
  modeState: AcpSessionModeState | undefined,
): string {
  if (modeId === "auto") {
    return modeState?.availableModes.some((mode) => mode.id === "auto") === true
      ? "auto"
      : "default";
  }
  return modeId === "yolo" || modeId === "auto_edit" ? "default" : modeId;
}

// Only calls that name T3's server: before agy 1.5.8 "Running <tool>" names no server, so another
// MCP server's tool of the same name would pass.
const ANTIGRAVITY_T3_MCP_TITLE = /^Run mcp_t3-code_(?<tool>[A-Za-z0-9_]+)\??$/;

// call_mcp_tool is the one call whose rawInput names a server and tool; in every other call
// rawInput is the tool's own arguments.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

const isAntigravityT3McpTool = (
  tool: string,
  toolArgs: Record<string, unknown> | undefined,
): boolean => {
  if (T3_MCP_TOOL_NAMES.has(tool) || tool === TOOL_SEARCH) return true;
  if (tool !== TOOL_CALL) return false;
  const target = typeof toolArgs?.name === "string" ? toolArgs.name.trim() : "";
  return (
    target.length > 0 &&
    target !== TOOL_CALL &&
    target !== TOOL_SEARCH &&
    T3_MCP_TOOL_NAMES.has(target)
  );
};

function isAntigravityT3McpRequest(request: EffectAcpSchema.RequestPermissionRequest): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      rawInput?.ServerName === "t3-code" &&
      rawInput.ToolName === proxiedTool &&
      isAntigravityT3McpTool(proxiedTool, unknownRecord(rawInput.Arguments))
    );
  }
  if (typeof rawInput?.CommandLine === "string") return false;
  const tool = ANTIGRAVITY_T3_MCP_TITLE.exec(title)?.groups?.tool;
  return tool !== undefined && isAntigravityT3McpTool(tool, rawInput);
}

export function antigravityPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
) {
  const disposition = acpPermissionDisposition(policy, request);
  if (disposition === "deny") return "deny";
  // T3 authorizes its own MCP server, so Auto and Auto-accept edits run it unasked, as Claude does.
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    isAntigravityT3McpRequest(request)
  ) {
    return "allow";
  }
  // agy's Auto has already reviewed what it sends; the user decides unless the sandbox forbids it.
  return policy.runtimeMode === "auto" ? "ask" : disposition;
}

/** The runtime mode an Antigravity session mode grants; the inverse of `antigravityPermissionMode`. */
export function antigravityRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "yolo":
      return "full-access";
    case "auto_edit":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
      return "approval-required";
    default:
      return undefined;
  }
}

export function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find((option) => option.id === "model");
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Runtime 1.4 reports thinking as its own option; 1.3 encoded it in the model ID. */
export function antigravityThinkingConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  const option = configOptions?.find((candidate) => candidate.category === "thought_level");
  return option?.type === "select" ? option : undefined;
}

/**
 * The listed model a runtime 1.3 ID belongs to: 1.4 lists `gemini-3.8-flash` where 1.3 listed
 * `gemini-3.8-flash-high`. The agent still accepts a saved old ID, so pass it through; the
 * current model may have no thinking option.
 */
export function legacyAntigravityFamily(listed: ReadonlyArray<string>, model: string) {
  return listed
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  const modelConfig = input.configOptions.find((option) => option.id === "model");
  const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) return input.model;
  if (!input.defaultModel) return current;
  const listed = antigravityModelOptions(input.configOptions).map((option) => option.value);
  // A 1.3 ID also sets a thinking level, so the alias selects the family the picker shows.
  return (
    (listed.includes(input.defaultModel)
      ? input.defaultModel
      : legacyAntigravityFamily(listed, input.defaultModel)) ?? current
  );
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setModel" | "setConfigOption"
    >;
    readonly model: string | null | undefined;
    readonly defaultModel?: string | undefined;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find((option) => option.id === "model");
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      defaultModel: input.defaultModel,
    });
    const explicit = Boolean(input.model) && input.model !== ANTIGRAVITY_DEFAULT_MODEL;
    if (resolved === undefined || (!explicit && resolved === current)) return current;
    const listed = antigravityModelOptions(configOptions).map((option) => option.value);
    const legacyFamily = listed.includes(resolved)
      ? undefined
      : legacyAntigravityFamily(listed, resolved);
    if (legacyFamily !== undefined) {
      yield* input.runtime
        .setConfigOption("model", resolved, { allowUnlistedValue: true })
        .pipe(Effect.mapError(input.mapError));
      return legacyFamily;
    }
    if (!listed.includes(resolved)) {
      return yield* Effect.fail(
        input.mapError(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Antigravity model '${resolved}' is unavailable for this Google account. Select an available model.`,
          ),
        ),
      );
    }
    yield* input.runtime.setModel(resolved).pipe(Effect.mapError(input.mapError));
    return resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly resolveAttachmentPath: (
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) => string | null;
  readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
}): Effect.fn.Return<
  ReadonlyArray<EffectAcpSchema.ContentBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  const text = input.input?.trim();
  if (text) blocks.push({ type: "text", text });
  let totalBytes = 0;

  for (const attachment of input.attachments ?? []) {
    const isPastedText =
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text";
    // The text already carries the path; keep folded pastes lazy so agents can search without embedding the whole file.
    const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const image = attachment.type === "image" && IMAGE_MIME_TYPES.has(mimeType);
    const audio = attachment.type === "file" && AUDIO_MIME_TYPES.has(mimeType);
    const pdf = attachment.type === "file" && mimeType === "application/pdf";
    const textFile =
      attachment.type === "file" &&
      (mimeType.startsWith("text/") ||
        TEXT_MIME_TYPES.has(mimeType) ||
        TEXT_FILE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase()));
    const isPathOnly =
      (attachment.type === "image" && (!image || input.promptCapabilities?.image !== true)) ||
      (attachment.type === "file" &&
        (isPastedText ||
          (audio
            ? input.promptCapabilities?.audio !== true
            : !(pdf || textFile) || input.promptCapabilities?.embeddedContext !== true)));
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const info = yield* fileSystem
      .stat(attachmentPath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Could not read attachment '${attachment.name}'.`,
          ),
        ),
      );
    if (info.type !== "File") {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    }
    if (isPathOnly) continue;
    const size = Number(info.size);
    const limit = image
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : audio
        ? ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES
        : pdf
          ? MAX_TOTAL_ATTACHMENT_BYTES
          : ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
    if (
      attachment.type === "file" &&
      (size > limit || totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES)
    ) {
      continue;
    }
    totalBytes += size;
    if (size > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Image '${attachment.name}' is too large. Antigravity accepts images up to 10 MiB and 50 MiB of native attachments per message.`,
      );
    }
    const uri = yield* path.toFileUrl(attachmentPath).pipe(
      Effect.map((url) => url.href),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(`Invalid attachment '${attachment.name}'.`),
      ),
    );
    if (pdf) {
      blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType, size });
      continue;
    }
    const bytes = yield* fileSystem.stream(attachmentPath, { bytesToRead: limit + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `Could not read attachment '${attachment.name}'.`,
        ),
      ),
    );
    totalBytes += bytes.length - size;
    if (bytes.length > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${attachment.name}' changed while being read and is too large.`,
      );
    }
    if (image) {
      blocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? mimeType,
      });
    } else if (audio) {
      blocks.push({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else {
      const encoding =
        bytes[0] === 0xff && bytes[1] === 0xfe
          ? "UTF-16LE"
          : bytes[0] === 0xfe && bytes[1] === 0xff
            ? "UTF-16BE"
            : "UTF-8";
      const decoded = Option.liftThrowable((data: Uint8Array) =>
        new TextDecoder(encoding, { fatal: true }).decode(data),
      )(bytes);
      // Other encodings and binary data stay path-only so the agent reads them with its own tools.
      if (Option.isNone(decoded) || decoded.value.includes("\0")) {
        totalBytes -= bytes.length;
        continue;
      }
      blocks.push({ type: "resource", resource: { uri, mimeType, text: decoded.value } });
    }
  }
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});

const decodeAntigravityMcpConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.Record(
        Schema.String,
        Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
      ),
    }),
  ),
);

const decodeAntigravityPluginPreferences = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

const decodeAntigravityPluginManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ disabled: Schema.optional(Schema.Boolean) })),
);

// agy skips a plugin without a manifest, with one that does not parse, or with
// `"disabled": true` unless config.json enables it.
const isAntigravityPluginLoaded = Effect.fn("isAntigravityPluginLoaded")(function* (
  pluginDirectory: string,
  enabled: boolean | undefined,
) {
  if (enabled === false) return false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
    const raw = yield* fs
      .readFileString(path.join(pluginDirectory, ...segments))
      .pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const manifest = yield* decodeAntigravityPluginManifest(raw.value.replace(/^\uFEFF/, "")).pipe(
      Effect.option,
    );
    return Option.isSome(manifest) && (manifest.value.disabled !== true || enabled === true);
  }
  return false;
});

const readEnabledMcpNames = Effect.fn("readEnabledMcpNames")(function* (configFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* fs
    .readFileString(configFile)
    .pipe(Effect.flatMap(decodeAntigravityMcpConfig), Effect.option);
  if (Option.isNone(config)) return [];
  return Object.entries(config.value.mcpServers)
    .filter(([, server]) => server.disabled !== true)
    .map(([name]) => name);
});

export const readAntigravityProfileMcpNames = Effect.fn("readAntigravityProfileMcpNames")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDirectory = path.join(profileDirectory, "config");
    const names = yield* readEnabledMcpNames(path.join(configDirectory, "mcp_config.json"));

    const pluginsDirectory = path.join(configDirectory, "plugins");
    const plugins = yield* fs.readDirectoryEntries(pluginsDirectory).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    if (plugins.length === 0) return names;
    const preferences = yield* fs
      .readFileString(path.join(configDirectory, "config.json"))
      .pipe(Effect.flatMap(decodeAntigravityPluginPreferences), Effect.option);
    const pluginPreferences = Option.isSome(preferences) ? preferences.value.plugins : undefined;
    for (const plugin of plugins.toSorted()) {
      const pluginDirectory = path.join(pluginsDirectory, plugin);
      if (
        !(yield* isAntigravityPluginLoaded(pluginDirectory, pluginPreferences?.[plugin]?.enabled))
      ) {
        continue;
      }
      // agy reports a plugin's server as `<plugin>_<server>` in GetMcpServerStates.
      const pluginNames = yield* readEnabledMcpNames(path.join(pluginDirectory, "mcp_config.json"));
      names.push(...pluginNames.map((name) => `${plugin}_${name}`));
    }
    return names;
  },
);

const AntigravityMcpStates = Schema.Struct({
  states: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({ serverName: Schema.String }),
        status: Schema.String,
      }),
    ),
  ),
});

const terminalProfileMcpStatuses = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

// agy registers profile MCP tools asynchronously. The language server in this process knows
// which servers have settled; the shared schema cache belongs to the whole profile.
export const waitForAntigravityProfileMcpServers = Effect.fn("waitForAntigravityProfileMcpServers")(
  function* (profileDirectory: string, logFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* readAntigravityProfileMcpNames(profileDirectory);
    if (names.length === 0) return;

    const log = yield* fs.readFileString(logFile).pipe(Effect.option);
    if (Option.isNone(log)) return;
    const port = Number(
      /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m.exec(
        log.value,
      )?.[1],
    );
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return;

    const settled = HttpClient.post(
      `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
      {
        headers: { "Connect-Protocol-Version": "1" },
        body: HttpBody.text("{}", "application/json"),
      },
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AntigravityMcpStates)),
      Effect.map(({ states = [] }) => {
        const complete = new Set(
          states
            .filter(({ status }) => terminalProfileMcpStatuses.has(status))
            .map(({ spec }) => spec.serverName),
        );
        return names.every((name) => complete.has(name));
      }),
      Effect.orElseSucceed(() => true),
    );
    yield* settled.pipe(
      Effect.repeat({ schedule: Schedule.spaced("250 millis"), while: (ready) => !ready }),
      Effect.timeoutOption("10 seconds"),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
    );
  },
);
