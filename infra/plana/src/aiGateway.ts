import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ProviderDriverKind,
  type ManagedPolicyDocument,
  type ManagedProviderInstance,
} from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

interface ManagedAiGatewayRuntimeContext {
  readonly accountId: string;
  readonly gatewayId: string;
  readonly gatewayToken: string;
  readonly orgId: string;
}

export interface ManagedAiGatewayProvider {
  /** Stable Alchemy logical ID suffix (e.g. "Anthropic", "OpenAi"). */
  readonly id: string;
  /** T3 Code provider driver kind in `ManagedPolicyDocument.limits.providers.instances`. */
  readonly driver: ProviderDriverKind;
  /** Cloudflare AI Gateway provider slug (e.g. "anthropic", "openai", "google-ai-studio"). */
  readonly providerSlug: string;
  /** Infisical / Alchemy secret name holding Plana's platform API key for this provider. */
  readonly secretName: string;
  /** Builds the locked environment variables that route this driver through AI Gateway. */
  readonly buildEnvironment: (
    context: ManagedAiGatewayRuntimeContext,
  ) => NonNullable<ManagedProviderInstance["environment"]>;
}

const CLAUDE_GATEWAY_AUTH_SENTINEL = "plana-ai-gateway";

export const aiGatewayProviderBaseUrl = (
  context: Pick<ManagedAiGatewayRuntimeContext, "accountId" | "gatewayId">,
  providerSlug: string,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(context.accountId)}/${encodeURIComponent(context.gatewayId)}/${encodeURIComponent(providerSlug)}`;

const aiGatewayHeaders = (
  context: Pick<ManagedAiGatewayRuntimeContext, "gatewayToken" | "orgId">,
): string =>
  [
    `cf-aig-authorization: Bearer ${context.gatewayToken}`,
    `cf-aig-metadata: ${JSON.stringify({ orgId: context.orgId })}`,
    // Require stored ProviderKeys instead of silently falling back to Cloudflare Unified Billing.
    "cf-aig-no-wholesale: true",
  ].join("\n");

/**
 * Plana-managed AI Gateway providers. Adding another provider (e.g. OpenAI Codex or Gemini) is
 * adding one entry here; Alchemy provisioning and per-org policy routing follow automatically.
 */
export const MANAGED_AI_GATEWAY_PROVIDERS: ReadonlyArray<ManagedAiGatewayProvider> = [
  {
    id: "Anthropic",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerSlug: "anthropic",
    secretName: "ANTHROPIC_API_KEY",
    buildEnvironment: (context) => [
      { name: "ANTHROPIC_BASE_URL", value: aiGatewayProviderBaseUrl(context, "anthropic") },
      // Clearing ANTHROPIC_API_KEY keeps `x-api-key` off the request so AI Gateway injects its
      // stored ProviderKey instead of forwarding a placeholder upstream.
      { name: "ANTHROPIC_API_KEY", value: "" },
      // Non-secret sentinel satisfies Claude Code's auth gate via `Authorization: Bearer`, which AI
      // Gateway does not treat as Anthropic Messages provider credentials.
      { name: "ANTHROPIC_AUTH_TOKEN", value: CLAUDE_GATEWAY_AUTH_SENTINEL },
      {
        name: "ANTHROPIC_CUSTOM_HEADERS",
        value: aiGatewayHeaders(context),
        sensitive: true,
      },
    ],
  },
];

/**
 * Resolves the enabled subset of `MANAGED_AI_GATEWAY_PROVIDERS` from `PLANA_AI_GATEWAY_PROVIDERS`:
 * - omitted: all of them
 * - `""` or `"none"`: none (kill-switch)
 * - comma-separated driver kinds or provider slugs (e.g. `"claudeAgent"` or `"anthropic"`)
 */
export const resolveEnabledAiGatewayProviders = Effect.fn(
  "PlanaAiGateway.resolveEnabledAiGatewayProviders",
)(function* (raw: string | undefined) {
  if (raw === undefined) return MANAGED_AI_GATEWAY_PROVIDERS;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "none") {
    return [] as ReadonlyArray<ManagedAiGatewayProvider>;
  }
  const byKey = new Map<string, ManagedAiGatewayProvider>();
  for (const provider of MANAGED_AI_GATEWAY_PROVIDERS) {
    byKey.set(provider.driver.toLowerCase(), provider);
    byKey.set(provider.providerSlug.toLowerCase(), provider);
  }
  const selected = new Set<ManagedAiGatewayProvider>();
  for (const token of trimmed.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized.length === 0) continue;
    const match = byKey.get(normalized);
    if (match === undefined) {
      return yield* Effect.die(
        `Unknown AI Gateway provider "${token.trim()}" in PLANA_AI_GATEWAY_PROVIDERS.`,
      );
    }
    selected.add(match);
  }
  return MANAGED_AI_GATEWAY_PROVIDERS.filter((provider) => selected.has(provider));
});

/** The providers `PLANA_AI_GATEWAY_PROVIDERS` enables, read by the deploy and by the Worker. */
export const EnabledAiGatewayProviders = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("PLANA_AI_GATEWAY_PROVIDERS"));
  return yield* resolveEnabledAiGatewayProviders(Option.getOrUndefined(raw));
});

const mergePinnedEnvironment = (
  existing: ManagedProviderInstance["environment"],
  gatewayEnv: NonNullable<ManagedProviderInstance["environment"]>,
): NonNullable<ManagedProviderInstance["environment"]> => {
  const gatewayNames = new Set(gatewayEnv.map((variable) => variable.name.toUpperCase()));
  const preserved = (existing ?? []).filter(
    (variable) => !gatewayNames.has(variable.name.toUpperCase()),
  );
  return [...preserved, ...gatewayEnv];
};

/**
 * Overlays Plana's locked AI Gateway routing onto an org's policy document for sandbox reads.
 * Preserves org-configured provider fields (such as `launchArgs` or unrelated env vars) and skips
 * drivers disallowed by `limits.providers.allowedDrivers`.
 */
export const applyAiGatewayPolicy = (
  document: ManagedPolicyDocument,
  context: ManagedAiGatewayRuntimeContext,
  providers: ReadonlyArray<ManagedAiGatewayProvider> = MANAGED_AI_GATEWAY_PROVIDERS,
): ManagedPolicyDocument => {
  const allowedDrivers = document.limits?.providers?.allowedDrivers;
  const applicable =
    allowedDrivers === undefined
      ? providers
      : providers.filter((provider) => allowedDrivers.includes(provider.driver));
  if (applicable.length === 0) return document;

  const existingInstances: Record<string, ManagedProviderInstance> = {
    ...document.limits?.providers?.instances,
  };
  for (const provider of applicable) {
    const existing = existingInstances[provider.driver];
    const gatewayEnv = provider.buildEnvironment(context);
    existingInstances[provider.driver] = {
      ...existing,
      locked: true,
      environment: mergePinnedEnvironment(existing?.environment, gatewayEnv),
    };
  }

  return {
    ...document,
    limits: {
      ...document.limits,
      providers: {
        ...document.limits?.providers,
        instances: existingInstances,
      },
    },
  };
};

const PlanaAiGatewayStore = Cloudflare.SecretsStore.Store("PlanaAiGatewaySecretsStore");

// No `id`: Alchemy names new gateways, and a deployed gateway keeps the id it was created with.
export const PlanaAiGateway = Effect.gen(function* () {
  const store = yield* PlanaAiGatewayStore;
  return yield* Cloudflare.AI.Gateway("PlanaAiGateway", {
    storeId: store.storeId,
    authentication: true,
    collectLogs: true,
    logManagement: 100_000,
    logManagementStrategy: "DELETE_OLDEST",
  });
});

export const PlanaAiGatewayRunToken = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const gateway = yield* PlanaAiGateway;
  return yield* Cloudflare.ApiToken.AccountApiToken("PlanaAiGatewayRunToken", {
    name: stage === "prod" ? "plana-ai-gateway-run" : `plana-ai-gateway-run-${stage}`,
    policies: [
      gateway.accountId.pipe(
        Output.map((accountId) => ({
          effect: "allow" as const,
          permissionGroups: ["AI Gateway Run" as const],
          resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
        })),
      ),
    ],
  });
});

/**
 * Provisions Plana's platform provider API keys into Cloudflare Secrets Store + AI Gateway.
 * Yielded only from the stack entrypoint (`alchemy.run.ts`), never inside a Worker init phase, so
 * upstream provider API keys are never bound into any Worker runtime.
 */
export const PlanaAiGatewayProviderKeys = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const store = yield* PlanaAiGatewayStore;
  const gateway = yield* PlanaAiGateway;
  const enabledProviders = yield* EnabledAiGatewayProviders;

  return yield* Effect.forEach(enabledProviders, (provider) =>
    Effect.gen(function* () {
      const value = yield* Config.schema(
        Schema.RedactedFromValue(Schema.NonEmptyString),
        provider.secretName,
      );
      const key = yield* Cloudflare.AI.ProviderKey(`PlanaAiGateway${provider.id}Key`, {
        store,
        gatewayId: gateway.gatewayId,
        providerSlug: provider.providerSlug,
        defaultConfig: true,
        value,
        comment: `Plana managed ${provider.providerSlug} key (${stage})`,
      });
      return { provider, key };
    }),
  );
});
