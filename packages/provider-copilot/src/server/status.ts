import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import { causeErrorTag } from "@t3tools/shared/observability";
import {
  brokenVersionDetail,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  providerModelsFromSettings,
  type ProviderProbeResult,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
} from "@t3tools/provider-core/server/snapshotProbe";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import type { CopilotSettings } from "../settings.ts";
import {
  COPILOT_FALLBACK_CAPABILITIES,
  COPILOT_FALLBACK_MODELS,
  copilotProviderModels,
  withCopilotAgents,
} from "./models.ts";
import {
  COPILOT_PROMPT_COMMANDS,
  COPILOT_PROVIDER,
  copilotCall,
  CopilotSdk,
  CopilotSdkError,
  type CopilotAgent,
  type CopilotAutoTier,
  type CopilotClientHandle,
  type CopilotModel,
  type CopilotSkill,
  hasGitHubToken,
} from "./sdk.ts";
import { copilotUsageLimits } from "./usageLimits.ts";

const PROBE_TIMEOUT_MS = 20_000;
const USAGE_PROBE_TIMEOUT_MS = 8_000;

const PRESENTATION = {
  displayName: "GitHub Copilot",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as const;

const COPILOT_SLASH_COMMANDS = [
  { ...COMPACT_SLASH_COMMAND, input: { hint: "Optional instructions" } },
  ...COPILOT_PROMPT_COMMANDS,
];

const PLAN_LABELS: Readonly<Record<string, string>> = {
  free: "Copilot Free",
  individual: "Copilot Pro",
  individual_pro: "Copilot Pro+",
  individual_max: "Copilot Max",
  access_pay_as_you_go: "Copilot Access",
  business: "Copilot Business",
  enterprise: "Copilot Enterprise",
};

function copilotSkills(skills: ReadonlyArray<CopilotSkill>): ReadonlyArray<ServerProviderSkill> {
  return skills.flatMap((skill) =>
    skill.path === undefined
      ? []
      : [
          {
            name: skill.commandName ?? skill.name,
            path: skill.path,
            enabled: skill.enabled,
            scope: skill.source,
            ...(skill.description.trim() ? { description: skill.description.trim() } : {}),
            ...(skill.userInvocable ? {} : { userInvocable: false }),
          },
        ],
  );
}

const snapshot = (
  settings: CopilotSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  found: {
    readonly models?: ReadonlyArray<CopilotModel>;
    readonly autoTiers?: ReadonlyArray<CopilotAutoTier>;
    readonly skills?: ReadonlyArray<CopilotSkill>;
    readonly agents?: ReadonlyArray<CopilotAgent>;
  } = {},
) =>
  buildServerProvider({
    presentation: PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: withCopilotAgents(
      providerModelsFromSettings(
        found.models === undefined
          ? COPILOT_FALLBACK_MODELS
          : copilotProviderModels(found.models, found.autoTiers ?? []),
        settings.customModels,
        COPILOT_FALLBACK_CAPABILITIES,
      ),
      found.agents ?? [],
    ),
    slashCommands: settings.enabled ? COPILOT_SLASH_COMMANDS : [],
    skills: copilotSkills(found.skills ?? []),
    probe,
  });

export const makePendingCopilotProvider = Effect.fn("makePendingCopilotProvider")(function* (
  settings: CopilotSettings,
) {
  return snapshot(settings, DateTime.formatIso(yield* DateTime.now), {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking GitHub Copilot CLI availability..."
      : "GitHub Copilot is disabled in T3 Code settings.",
  });
});

const optional = <A>(operation: string, call: () => Promise<A>) =>
  copilotCall(operation, call).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("GitHub Copilot status detail unavailable.", {
        operation: error.operation,
        reason: error.reason,
      }),
    ),
    Effect.orElseSucceed(() => undefined),
  );

const signedInAuth = (
  auth: Awaited<ReturnType<CopilotClientHandle["auth"]>>,
): ServerProvider["auth"] => ({
  status: "authenticated",
  // The GitHub CLI's login and an instance's own token are not Copilot's to sign out of.
  canLogout: auth.authType === "user",
  // The account's name; clients hide this field until asked, as they do an address.
  ...(auth.login?.trim() ? { email: auth.login.trim() } : {}),
});

const NO_ACCESS = "This GitHub account cannot use GitHub Copilot.";

const readAccount = Effect.fnUntraced(function* (client: CopilotClientHandle, cwd: string) {
  const auth = yield* copilotCall("auth.status", () => client.auth());
  const own = {
    auth,
    models: yield* copilotCall("models.own", () => client.ownModels()),
    autoTiers: [],
    quota: undefined,
    account: undefined,
  };
  if (!auth.isAuthenticated) {
    if (own.models.length === 0) {
      return yield* new CopilotSdkError({ operation: "auth.status", reason: "not_signed_in" });
    }
    const [skills, agents] = yield* Effect.all(
      [
        optional("skills.discover", () => client.skills(cwd)),
        optional("agents.discover", () => client.agents(cwd)),
      ],
      { concurrency: "unbounded" },
    );
    return { ...own, skills, agents };
  }
  const [models, autoTiers, quota, account, skills, agents] = yield* Effect.all(
    [
      copilotCall("models.list", () => client.models()).pipe(Effect.result),
      // Without its tiers Fusion would turn back into "Auto", so a failure fails the check.
      copilotCall("models.autoTiers", () => client.autoTiers()).pipe(Effect.result),
      optional("account.getQuota", () => client.quota()),
      optional("account.getCurrentAuth", () => client.account()),
      optional("skills.discover", () => client.skills(cwd)),
      optional("agents.discover", () => client.agents(cwd)),
    ],
    { concurrency: "unbounded" },
  );
  const listed = Result.all({ models, autoTiers });
  if (Result.isFailure(listed) || listed.success.models.length === 0) {
    if (account?.chatEnabled === false) {
      if (own.models.length > 0) return { ...own, skills, agents };
      return {
        auth,
        noAccess: account.canSignUp
          ? `${NO_ACCESS} Sign up at https://github.com/features/copilot, then refresh.`
          : `${NO_ACCESS} Check your plan, or ask your company for access.`,
      };
    }
    if (Result.isFailure(listed)) return yield* listed.failure;
  }
  return { auth, ...listed.success, quota, account, skills, agents };
});

/** `models` holds the full catalog, and is absent when Copilot could not list it. */
export const checkCopilotProvider = Effect.fn("checkCopilotProvider")(function* (
  settings: CopilotSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  compatibility: ProviderCompatibilityLookup,
) {
  if (!settings.enabled) return { provider: yield* makePendingCopilotProvider(settings) };
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const sdk = yield* CopilotSdk;
  let version: string | null = null;
  const failed = (
    message: string,
    probe: Partial<Pick<ProviderProbeResult, "installed" | "auth">> = {},
  ) => ({
    provider: snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message,
      ...probe,
    }),
  });

  const result = yield* Effect.gen(function* () {
    const client = yield* sdk.open({
      binaryPath: settings.binaryPath,
      environment: providerProbeEnvironment(environment),
      cwd,
    });
    const found = yield* copilotCall("status", () => client.version());
    version = found;
    const broken = brokenVersionDetail({
      name: "GitHub Copilot CLI",
      version: found,
      advisory: yield* compatibility(COPILOT_PROVIDER, found),
    });
    return broken === undefined ? { broken, ...(yield* readAccount(client, cwd)) } : { broken };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("copilot", PROBE_TIMEOUT_MS, environment)),
    Effect.result,
  );

  if (Result.isFailure(result)) {
    const error = result.failure;
    // Without a version there is no update to offer, and an update is what an old CLI needs.
    version ??= error.version ?? null;
    yield* Effect.logWarning("GitHub Copilot status check failed.", {
      operation: error.operation,
      reason: error.reason,
    });
    const signedOut = error.reason === "not_signed_in";
    return failed(
      signedOut && hasGitHubToken(environment)
        ? "GitHub Copilot did not accept this provider's GitHub token. Check it under Environment variables."
        : error.message,
      {
        installed: error.reason !== "not_installed",
        ...(signedOut ? { auth: { status: "unauthenticated" } } : {}),
      },
    );
  }
  if (Option.isNone(result.success)) {
    return failed("GitHub Copilot CLI took too long to answer. Refresh its status to try again.");
  }
  const found = result.success.value;
  if (found.broken !== undefined) return failed(found.broken);
  if (found.noAccess !== undefined) {
    return failed(found.noAccess, { auth: signedInAuth(found.auth) });
  }
  const { auth, models, autoTiers, quota, account, skills, agents } = found;
  const plan = account?.plan;
  const label = plan === undefined ? undefined : PLAN_LABELS[plan];
  const usageLimits =
    quota === undefined ? undefined : copilotUsageLimits(quota, checkedAt, account?.quotaReset);
  const probe: ProviderProbeResult = {
    installed: true,
    version,
    status: models.length > 0 ? "ready" : "warning",
    auth: auth.isAuthenticated
      ? { ...signedInAuth(auth), ...(label === undefined ? {} : { label }) }
      : { status: "unknown" },
    ...(models.length > 0
      ? auth.isAuthenticated
        ? {}
        : { message: "Using your own models. Sign in to use GitHub's models too." }
      : { message: "GitHub Copilot returned no models." }),
    ...(usageLimits === undefined ? {} : { usageLimits }),
  };
  return {
    provider: snapshot(settings, checkedAt, probe, {
      models,
      autoTiers,
      ...(skills === undefined ? {} : { skills }),
      ...(agents === undefined ? {} : { agents }),
    }),
    models,
  };
});

/** Lightweight quota refresh: skips version, catalog, skills, agents, and enrichment. */
export const checkCopilotUsageLimits = Effect.fn("checkCopilotUsageLimits")(function* (
  settings: CopilotSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  if (!settings.enabled) return undefined;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const sdk = yield* CopilotSdk;
  const result = yield* Effect.gen(function* () {
    const client = yield* sdk.open({
      binaryPath: settings.binaryPath,
      environment: providerProbeEnvironment(environment),
      cwd,
    });
    const [quota, account, auth] = yield* Effect.all(
      [
        copilotCall("account.getQuota", () => client.quota()),
        optional("account.getCurrentAuth", () => client.account()),
        optional("auth.status", () => client.auth()),
      ],
      { concurrency: "unbounded" },
    );
    return { quota, account, auth };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("copilot", USAGE_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(result)) {
    const error = result.failure;
    yield* Effect.logWarning("GitHub Copilot usage check failed.", {
      operation: error.operation,
      reason: error.reason,
    });
    if (error.reason === "not_signed_in") return undefined;
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: error.message,
    });
  }
  if (Option.isNone(result.success)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "GitHub Copilot CLI took too long to answer. Refresh its status to try again.",
    });
  }
  const { quota, account, auth } = result.success.value;
  if (auth?.isAuthenticated === false) return undefined;
  const plan = account?.plan;
  const label = plan === undefined ? undefined : PLAN_LABELS[plan];
  const email = auth?.login?.trim() || undefined;
  const usageLimits = copilotUsageLimits(quota, checkedAt, account?.quotaReset);
  if (usageLimits === undefined) return undefined;
  const probeAuth =
    label !== undefined || email !== undefined
      ? {
          ...(email !== undefined ? { email } : {}),
          ...(label !== undefined ? { label } : {}),
        }
      : undefined;
  return probeAuth === undefined ? usageLimits : { usageLimits, auth: probeAuth };
});

/** What a project adds; `agents` is absent when Copilot could not list them. */
export const discoverCopilotWorkspace = Effect.fn("discoverCopilotWorkspace")(function* (
  settings: CopilotSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const sdk = yield* CopilotSdk;
  const client = yield* sdk.open({
    binaryPath: settings.binaryPath,
    environment: providerProbeEnvironment(environment),
    cwd,
  });
  const [skills, agents] = yield* Effect.all(
    [
      copilotCall("skills.discover", () => client.skills(cwd)),
      optional("agents.discover", () => client.agents(cwd)),
    ],
    { concurrency: "unbounded" },
  );
  return { skills: copilotSkills(skills), agents };
}, Effect.scoped);

export const enrichCopilotSnapshot = Effect.fn("enrichCopilotSnapshot")(function* (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}) {
  yield* enrichProviderSnapshotWithVersionAdvisory(input.snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap(input.publishSnapshot),
    Effect.catchCause((cause) =>
      Effect.logWarning("GitHub Copilot version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
  );
});
