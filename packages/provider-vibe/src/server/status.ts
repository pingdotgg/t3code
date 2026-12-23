import {
  type ModelCapabilities,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { DEFAULT_VIBE_LOCAL_MODEL_ID, type VibeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createModelCapabilities } from "@t3tools/shared/model";

import {
  COMPACT_SLASH_COMMAND,
  buildSelectOptionDescriptor,
  buildServerProvider,
  isCommandMissingCause,
  providerModelsFromSettings,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { AccountView, ConfigView, VibeAppServerClient } from "@t3tools/vibe-app-server/client";
import {
  DEFAULT_VIBE_MODEL,
  VIBE_DEFAULT_BINARY,
  withVibeAppServerClient,
} from "./appServerSupport.ts";
import { accountViewToUsageLimits } from "./usageLimits.ts";

const VIBE_PRESENTATION = {
  displayName: "Vibe",
  badgeLabel: "Early Access",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"] as const,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: DEFAULT_VIBE_MODEL,
    name: "Mistral Large 4",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

const fallbackModelsFor = (settings: VibeSettings): ReadonlyArray<ServerProviderModel> =>
  settings.localModelEnabled
    ? [
        {
          slug: "local",
          name: settings.localModelId.trim() || DEFAULT_VIBE_LOCAL_MODEL_ID,
          isCustom: false,
          isDefault: true,
          capabilities: EMPTY_CAPABILITIES,
        },
      ]
    : FALLBACK_MODELS;

const PROBE_TIMEOUT_MS = 30_000;

const encodeVibeAllowanceFingerprintKey = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal("vibe-allowance"),
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
    ]),
  ),
);

function authFromAccount(account: AccountView): ServerProviderAuth {
  switch (account.status) {
    case "ready":
      return {
        status: "authenticated",
        type: "vibe",
        label: account.plan?.title?.trim() || account.plan?.name?.trim() || "Vibe",
      };
    case "missing_key":
    case "unauthorized":
      return { status: "unauthenticated", type: "vibe", label: "Vibe" };
    default:
      return { status: "unknown" };
  }
}

/** Thinking levels advertised by a model become a select option descriptor, like Grok's effort picker. */
function buildVibeCapabilities(model: {
  thinkingLevels?: ReadonlyArray<string> | undefined;
  thinking?: string | undefined;
}): ModelCapabilities {
  const levels = (model.thinkingLevels ?? []).filter((level) => level.trim().length > 0);
  if (levels.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "thinking",
        label: "Thinking",
        options: levels.map((level) => ({
          value: level,
          label: level,
          ...(model.thinking === level ? { isDefault: true } : {}),
        })),
      }),
    ],
  });
}

export function vibeModelsFromConfig(
  config: ConfigView,
  fallback: ReadonlyArray<ServerProviderModel> = FALLBACK_MODELS,
): ReadonlyArray<ServerProviderModel> {
  const entries = config.models ?? [];
  if (entries.length === 0) return [...fallback];
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const entry of entries) {
    const slug = entry.alias?.trim() || entry.name.trim();
    if (!slug || seen.has(slug) || entry.requires != null) continue;
    seen.add(slug);
    models.push({
      slug,
      name: entry.displayName?.trim() || entry.name.trim() || slug,
      isCustom: false,
      ...(config.defaultModelAlias !== undefined && config.defaultModelAlias === slug
        ? { isDefault: true }
        : {}),
      capabilities: buildVibeCapabilities(entry),
    });
  }
  // A listed catalog is the answer, also when it leaves no model this account can run.
  return models;
}

export const buildInitialVibeProviderSnapshot = Effect.fn(
  "VibeStatus.buildInitialVibeProviderSnapshot",
)(function* (settings: VibeSettings) {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = providerModelsFromSettings(
    fallbackModelsFor(settings),
    settings.customModels,
    EMPTY_CAPABILITIES,
  );
  return buildServerProvider({
    presentation: VIBE_PRESENTATION,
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
        ? "Checking Mistral Vibe availability..."
        : "Vibe is disabled in T3 Code settings.",
    },
  });
});

const readVibeAllowanceFingerprint = Effect.fn("VibeStatus.readAllowanceFingerprint")(function* (
  client: VibeAppServerClient,
  sessionId: string,
) {
  const result = yield* client.identityRead(sessionId).pipe(
    Effect.orElseSucceed(() => null),
    Effect.timeoutOption("2 seconds"),
  );
  const identity = Option.getOrNull(result);
  const accountId = identity?.id.trim();
  if (!accountId) return undefined;
  const hash = yield* Digest.Digest;
  // Use provider-issued IDs so linked environments match without sending an e-mail or raw IDs.
  const key = yield* encodeVibeAllowanceFingerprintKey([
    "vibe-allowance",
    accountId,
    identity?.workspace?.id.trim() || null,
    identity?.organization?.id.trim() || null,
  ]);
  return yield* hash.digestHex(Digest.sha256, new TextEncoder().encode(key));
});

interface VibeProbeResult {
  readonly version: string | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly installed: boolean;
  readonly message?: string;
  readonly account?: VibeAccountStatus | undefined;
}

export interface VibeAccountStatus {
  readonly auth: ServerProviderAuth;
  readonly usageLimits: ServerProviderUsageLimits | undefined;
}

export const readVibeAccountStatus = Effect.fn("VibeStatus.readAccountStatus")(function* (
  client: VibeAppServerClient,
  sessionId: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const account = yield* client.accountRead(sessionId).pipe(
    Effect.catchTags({
      VibeAppServerRequestError: (error) =>
        error.code === "unauthorized"
          ? Effect.succeed({ status: "unauthorized" as const })
          : Effect.fail(error),
    }),
  );
  const usageLimits = accountViewToUsageLimits(account, checkedAt);
  const credentialFingerprint =
    account.status === "ready"
      ? yield* readVibeAllowanceFingerprint(client, sessionId).pipe(
          Effect.provide(Digest.layerWebCrypto),
        )
      : undefined;
  return {
    auth: authFromAccount(account),
    usageLimits: credentialFingerprint ? { ...usageLimits, credentialFingerprint } : usageLimits,
  } satisfies VibeAccountStatus;
});

/** An answer without a budget does not withdraw the last allowance read for the same account. */
export const keepVibeAllowance = (
  previous: VibeAccountStatus | undefined,
  next: VibeAccountStatus,
): VibeAccountStatus =>
  next.auth.status === "authenticated" &&
  next.usageLimits?.unavailable?.reason === "unsupported" &&
  next.usageLimits.credentialFingerprint !== undefined &&
  previous?.usageLimits?.credentialFingerprint === next.usageLimits.credentialFingerprint &&
  previous.usageLimits.windows.length > 0
    ? { ...next, usageLimits: previous.usageLimits }
    : next;

const probeVibeAppServer = Effect.fn("VibeStatus.probeVibeAppServer")(function* (
  settings: VibeSettings,
  environment: NodeJS.ProcessEnv,
  probeCwd: string,
): Effect.fn.Return<VibeProbeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  let version: string | null = null;
  const fallbackModels = fallbackModelsFor(settings);
  const fallback = (message: string, installed = true): VibeProbeResult => ({
    version,
    models: fallbackModels,
    installed,
    message,
  });
  return yield* Effect.scoped(
    withVibeAppServerClient(
      {
        settings,
        cwd: probeCwd,
        // `disabledTools` hides MCP tools, but Vibe would still start the user's MCP servers.
        environment: {
          ...environment,
          VIBE_ENABLE_MCP: "false",
          VIBE_ENABLE_CONNECTORS: "false",
        },
        clientName: "t3-code-provider-probe",
      },
      (client, serverInfo) =>
        Effect.gen(function* () {
          version = serverInfo.version;
          let config = yield* client.configRead();
          let account: VibeAccountStatus | undefined;
          // `account/read` only answers for a session; an ephemeral one is deleted right after.
          yield* client
            .sessionStart({
              kind: "ephemeral",
              agentConfig: {
                cwd: probeCwd,
                headless: true,
                agent: "ask",
                autoApprove: false,
                disabledTools: ["*"],
                trustWorkspace: false,
              },
              sessionOnly: true,
            })
            .pipe(
              Effect.flatMap(({ state }) =>
                Effect.gen(function* () {
                  account = yield* readVibeAccountStatus(client, state.session.id).pipe(
                    Effect.orElseSucceed(() => undefined),
                  );
                  // Vibe fetches its model catalog for a session; before that it lists only its built-in model.
                  yield* client.sessionReadyWait(state.session.id).pipe(Effect.ignore);
                  config = yield* client.configRead();
                }).pipe(
                  Effect.ensuring(
                    client
                      .sessionDelete(state.session.id)
                      .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
                  ),
                ),
              ),
              // A cold start fetches the account and catalog; within the 30-second probe limit.
              Effect.timeoutOption("20 seconds"),
              Effect.ignore,
            );
          return {
            version,
            models: vibeModelsFromConfig(config, fallbackModels),
            installed: true,
            account,
          } satisfies VibeProbeResult;
        }),
    ),
  ).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("vibe", PROBE_TIMEOUT_MS, environment)),
    Effect.map((option) =>
      Option.getOrElse(option, () => fallback("Vibe app server timed out while probing.")),
    ),
    Effect.catchCause((cause) => {
      const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
      const missing =
        failure?._tag === "VibeAppServerProtocolError" && isCommandMissingCause(failure.cause);
      const message = missing
        ? `Mistral Vibe (\`${settings.binaryPath || VIBE_DEFAULT_BINARY}\`) is not installed or not on PATH.`
        : version === null &&
            failure?._tag === "VibeAppServerRequestError" &&
            failure.code === "terminated"
          ? "The Vibe app server exited while starting. Reinstalling Mistral Vibe may fix it."
          : "Vibe app server probe failed.";
      return Effect.logWarning("Vibe app server probe failed").pipe(
        Effect.annotateLogs({ failure: failure?._tag ?? "unexpected" }),
        Effect.map(() => fallback(message, !missing)),
      );
    }),
  );
});

export const checkVibeProviderStatus = Effect.fn("VibeStatus.checkVibeProviderStatus")(function* (
  settings: VibeSettings,
  environment: NodeJS.ProcessEnv,
  probeCwd: string,
  accountCache?: Ref.Ref<VibeAccountStatus | undefined>,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return yield* buildInitialVibeProviderSnapshot(settings);
  }
  const cache = accountCache ?? (yield* Ref.make<VibeAccountStatus | undefined>(undefined));
  const cachedBefore = yield* Ref.get(cache);
  const probe = yield* probeVibeAppServer(settings, environment, probeCwd);
  // A live update published while the probe ran is newer; otherwise the probe's own read wins.
  const account = yield* Ref.updateAndGet(cache, (cached) =>
    cached !== cachedBefore || !probe.account || (cached && probe.account.auth.status === "unknown")
      ? cached
      : keepVibeAllowance(cached, probe.account),
  );
  const models = providerModelsFromSettings(
    probe.models,
    settings.customModels,
    EMPTY_CAPABILITIES,
  );
  return buildServerProvider({
    presentation: VIBE_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: probe.installed,
      version: probe.version,
      // Only a live session can check sign-in, so Vibe stays selectable once its handshake completes.
      status: probe.version === null ? "error" : probe.message ? "warning" : "ready",
      auth: account?.auth ?? { status: "unknown" },
      ...(probe.message ? { message: probe.message } : {}),
      ...(account?.usageLimits ? { usageLimits: account.usageLimits } : {}),
    },
  });
});
