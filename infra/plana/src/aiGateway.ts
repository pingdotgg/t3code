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

export const MANAGED_AI_GATEWAY_PROVIDERS = ["anthropic"] as const;
export type ManagedAiGatewayProvider = (typeof MANAGED_AI_GATEWAY_PROVIDERS)[number];

/** Parses `PLANA_AI_GATEWAY_PROVIDERS` (default `"anthropic"`; `"none"` disables AI Gateway). */
export const resolveEnabledAiGatewayProviders = (
  raw: string | undefined,
): ReadonlyArray<ManagedAiGatewayProvider> => {
  if (raw === undefined || raw.trim().length === 0) return MANAGED_AI_GATEWAY_PROVIDERS;
  const tokens = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  if (tokens.includes("none")) return [];
  return MANAGED_AI_GATEWAY_PROVIDERS.filter((provider) => tokens.includes(provider));
};

export const EnabledAiGatewayProviders = Config.option(
  Config.String("PLANA_AI_GATEWAY_PROVIDERS"),
).pipe(Effect.map((raw) => resolveEnabledAiGatewayProviders(Option.getOrUndefined(raw))));

export interface AiGatewayRuntimeContext {
  readonly accountId: string;
  readonly gatewayId: string;
  readonly gatewayToken: string;
  readonly orgId: string;
}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_GATEWAY_AUTH_SENTINEL = "plana-ai-gateway";

export const aiGatewayAnthropicBaseUrl = (
  context: Pick<AiGatewayRuntimeContext, "accountId" | "gatewayId">,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(context.accountId)}/${encodeURIComponent(context.gatewayId)}/anthropic`;

/** Overlays Plana's locked Cloudflare AI Gateway routing onto `claudeAgent` for sandbox reads. */
export const applyAiGatewayPolicy = (
  document: ManagedPolicyDocument,
  context: AiGatewayRuntimeContext,
): ManagedPolicyDocument => {
  const allowedDrivers = document.limits?.providers?.allowedDrivers;
  if (allowedDrivers !== undefined && !allowedDrivers.includes(CLAUDE_DRIVER)) {
    return document;
  }
  const gatewayEnv: NonNullable<ManagedProviderInstance["environment"]> = [
    { name: "ANTHROPIC_BASE_URL", value: aiGatewayAnthropicBaseUrl(context) },
    // Clearing ANTHROPIC_API_KEY keeps `x-api-key` off the request so AI Gateway injects its stored ProviderKey.
    { name: "ANTHROPIC_API_KEY", value: "" },
    // Non-secret sentinel satisfies Claude Code's auth gate without acting as Anthropic provider credentials.
    { name: "ANTHROPIC_AUTH_TOKEN", value: CLAUDE_GATEWAY_AUTH_SENTINEL },
    {
      name: "ANTHROPIC_CUSTOM_HEADERS",
      value: [
        `cf-aig-authorization: Bearer ${context.gatewayToken}`,
        `cf-aig-metadata: ${JSON.stringify({ orgId: context.orgId })}`,
        "cf-aig-no-wholesale: true",
      ].join("\n"),
      sensitive: true,
    },
  ];
  const existingInstances = document.limits?.providers?.instances;
  const existingClaude = existingInstances?.[CLAUDE_DRIVER];
  const gatewayNames = new Set(gatewayEnv.map((variable) => variable.name.toUpperCase()));
  const preserved = (existingClaude?.environment ?? []).filter(
    (variable) => !gatewayNames.has(variable.name.toUpperCase()),
  );
  return {
    ...document,
    limits: {
      ...document.limits,
      providers: {
        ...document.limits?.providers,
        instances: {
          ...existingInstances,
          [CLAUDE_DRIVER]: {
            ...existingClaude,
            locked: true,
            environment: [...preserved, ...gatewayEnv],
          },
        },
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
 * Provisions Plana's platform `ANTHROPIC_API_KEY` into Cloudflare Secrets Store + AI Gateway.
 * Yielded only from `alchemy.run.ts`, never inside a Worker init phase.
 */
export const PlanaAiGatewayAnthropicKey = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const store = yield* PlanaAiGatewayStore;
  const gateway = yield* PlanaAiGateway;
  const value = yield* Config.schema(
    Schema.RedactedFromValue(Schema.NonEmptyString),
    "ANTHROPIC_API_KEY",
  );
  return yield* Cloudflare.AI.ProviderKey("PlanaAiGatewayAnthropicKey", {
    store,
    gatewayId: gateway.gatewayId,
    providerSlug: "anthropic",
    defaultConfig: true,
    value,
    comment: `Plana managed anthropic key (${stage})`,
  });
});
