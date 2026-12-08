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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

class AiGatewayConfigError extends Schema.TaggedError<AiGatewayConfigError>()(
  "AiGatewayConfigError",
  {
    raw: Schema.String,
    unknownProvider: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown AI Gateway provider "${this.unknownProvider}" in PLANA_AI_GATEWAY_PROVIDERS.`;
  }
}

interface ManagedAiGatewayEnvVar {
  readonly name: string;
  readonly value: string;
  readonly sensitive?: boolean;
}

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
  /** Provider key alias stored in AI Gateway; defaults to `"default"`. */
  readonly alias?: string;
  /** Builds the locked environment variables that route this driver through AI Gateway. */
  readonly buildEnvironment: (
    context: ManagedAiGatewayRuntimeContext,
  ) => ReadonlyArray<ManagedAiGatewayEnvVar>;
}

const GATEWAY_ID_MAX_LENGTH = 64;
const CLAUDE_GATEWAY_AUTH_SENTINEL = "plana-ai-gateway";

export const aiGatewayIdForStage = (stage: string): string => {
  if (stage === "prod") return "plana";
  const slug = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `plana-${slug || "dev"}`.slice(0, GATEWAY_ID_MAX_LENGTH);
};

export const aiGatewayProviderBaseUrl = (
  context: Pick<ManagedAiGatewayRuntimeContext, "accountId" | "gatewayId">,
  providerSlug: string,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(context.accountId)}/${encodeURIComponent(context.gatewayId)}/${encodeURIComponent(providerSlug)}`;

const aiGatewayHeaders = (
  context: Pick<ManagedAiGatewayRuntimeContext, "gatewayToken" | "orgId">,
  extraHeaders?: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<readonly [string, string]> => [
  ["cf-aig-authorization", `Bearer ${context.gatewayToken}`],
  ["cf-aig-metadata", JSON.stringify({ orgId: context.orgId })],
  // Require stored ProviderKeys instead of silently falling back to Cloudflare Unified Billing.
  ["cf-aig-no-wholesale", "true"],
  ...(extraHeaders ?? []),
];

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
      {
        name: "ANTHROPIC_BASE_URL",
        value: aiGatewayProviderBaseUrl(context, "anthropic"),
      },
      // Clearing ANTHROPIC_API_KEY keeps `x-api-key` off the request so AI Gateway injects its
      // stored ProviderKey instead of forwarding a placeholder upstream.
      {
        name: "ANTHROPIC_API_KEY",
        value: "",
      },
      // Non-secret sentinel satisfies Claude Code's auth gate via `Authorization: Bearer`, which AI
      // Gateway does not treat as Anthropic Messages provider credentials.
      {
        name: "ANTHROPIC_AUTH_TOKEN",
        value: CLAUDE_GATEWAY_AUTH_SENTINEL,
      },
      {
        name: "ANTHROPIC_CUSTOM_HEADERS",
        value: aiGatewayHeaders(context)
          .map(([name, value]) => `${name}: ${value}`)
          .join("\n"),
        sensitive: true,
      },
    ],
  },
];

/**
 * Resolves the enabled subset of `catalog` from `PLANA_AI_GATEWAY_PROVIDERS`:
 * - omitted: all providers in `catalog`
 * - `""` or `"none"`: none (kill-switch)
 * - comma-separated driver kinds or provider slugs (e.g. `"claudeAgent"` or `"anthropic"`)
 */
export const resolveEnabledAiGatewayProviders = Effect.fn(
  "PlanaAiGateway.resolveEnabledAiGatewayProviders",
)(function* (
  raw: string | undefined,
  catalog: ReadonlyArray<ManagedAiGatewayProvider> = MANAGED_AI_GATEWAY_PROVIDERS,
) {
  if (raw === undefined) return catalog;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "none") {
    return [] as ReadonlyArray<ManagedAiGatewayProvider>;
  }
  const byKey = new Map<string, ManagedAiGatewayProvider>();
  for (const provider of catalog) {
    byKey.set(provider.driver.toLowerCase(), provider);
    byKey.set(provider.providerSlug.toLowerCase(), provider);
  }
  const selected = new Set<ManagedAiGatewayProvider>();
  for (const token of trimmed.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized.length === 0) continue;
    const match = byKey.get(normalized);
    if (match === undefined) {
      return yield* new AiGatewayConfigError({ raw, unknownProvider: token.trim() });
    }
    selected.add(match);
  }
  return catalog.filter((provider) => selected.has(provider));
});

const mergePinnedEnvironment = (
  existing: ManagedProviderInstance["environment"],
  gatewayEnv: ReadonlyArray<ManagedAiGatewayEnvVar>,
): NonNullable<ManagedProviderInstance["environment"]> => {
  const gatewayNames = new Set(gatewayEnv.map((variable) => variable.name.toUpperCase()));
  const preserved = (existing ?? []).filter(
    (variable) => !gatewayNames.has(variable.name.toUpperCase()),
  );
  return [
    ...preserved,
    ...gatewayEnv.map((variable) => ({
      name: variable.name,
      value: variable.value,
      ...(variable.sensitive === true ? { sensitive: true } : {}),
    })),
  ];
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
  if (providers.length === 0) return document;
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

export const PlanaAiGateway = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const store = yield* PlanaAiGatewayStore;
  return yield* Cloudflare.AI.Gateway("PlanaAiGateway", {
    id: aiGatewayIdForStage(stage),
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
  const rawProviders = yield* Config.option(Config.String("PLANA_AI_GATEWAY_PROVIDERS"));
  const enabledProviders = yield* resolveEnabledAiGatewayProviders(
    Option.getOrUndefined(rawProviders),
  ).pipe(Effect.orDie);

  const configured: Array<{
    readonly provider: ManagedAiGatewayProvider;
    readonly key: Cloudflare.AI.ProviderKey;
  }> = [];
  for (const provider of enabledProviders) {
    const value = yield* Config.Redacted(provider.secretName);
    const key = yield* Cloudflare.AI.ProviderKey(`PlanaAiGateway${provider.id}Key`, {
      store,
      gatewayId: gateway.gatewayId,
      providerSlug: provider.providerSlug,
      alias: provider.alias ?? "default",
      defaultConfig: true,
      value,
      comment: `Plana managed ${provider.providerSlug} key (${stage})`,
    });
    configured.push({ provider, key });
  }
  return configured;
});
