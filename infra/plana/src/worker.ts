import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { PLANA_ENVIRONMENT_THEME } from "@t3tools/shared/planaTheme";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";

import * as PlanaAiGateway from "./aiGateway.ts";
import { makeClerkTokenVerifier } from "./clerkAuth.ts";
import * as PolicyHttp from "./http.ts";
import * as OrgPolicyObject from "./orgPolicyObject.ts";
import * as PolicyControlPlane from "./service.ts";

const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";
// Keep console/exception logs without recording per-request invocation URLs/headers.
const POLICY_WORKER_OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false },
} as const;

const OrgTokensEnvSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      read: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
      admin: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
    }),
  ),
);
const decodeOrgTokensEnvExit = Schema.decodeUnknownExit(OrgTokensEnvSchema);

// The decode error is dropped because its message can quote the secret value.
const parseOrgTokens = Effect.fn("PolicyWorker.parseOrgTokens")(function* (
  raw: Option.Option<Redacted.Redacted<string>>,
) {
  if (Option.isNone(raw)) return undefined;
  const decoded = decodeOrgTokensEnvExit(Redacted.value(raw.value));
  if (Exit.isFailure(decoded)) {
    return yield* Effect.die(
      'PLANA_POLICY_ORG_TOKENS is not JSON shaped like {"<orgId>": {"read"?: "<token>", "admin"?: "<token>"}} with non-empty tokens',
    );
  }
  return decoded.value;
});

const DEFAULT_EXECUTOR_MCP_URL = "https://executor-next.planasolutions.ai/mcp";

export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

const nonEmptyStringConfig = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim().length > 0)),
  );

const nonEmptyRedactedConfig = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
  );

/**
 * Overlays server-owned read-only defaults onto an org policy:
 * 1. Plana's bundled `"plana"` theme (unless the org published its own `"plana"` theme).
 * 2. Locked Executor MCP server (`settings.mcpServers.executor`) and `mcpAppPages.server` when configured.
 */
export function applyPlanaReadOverlay(
  document: ManagedPolicyDocument,
  options: {
    readonly executor?: { readonly url: string; readonly token: string };
  },
): ManagedPolicyDocument {
  const existingThemes = document.themes ?? [];
  const hasPlanaTheme = existingThemes.some((theme) => theme.id === PLANA_ENVIRONMENT_THEME.id);
  const themes = hasPlanaTheme ? existingThemes : [PLANA_ENVIRONMENT_THEME, ...existingThemes];

  let settings = document.settings;
  if (options.executor !== undefined) {
    settings = {
      ...settings,
      "mcpServers.executor": {
        value: {
          enabled: true,
          transport: {
            type: "http",
            url: options.executor.url,
            headers: [
              {
                name: "Authorization",
                value: `Bearer ${options.executor.token}`,
                sensitive: true,
              },
            ],
            alwaysLoad: true,
          },
        },
        locked: true,
      },
      "mcpAppPages.server": {
        value: "executor",
        locked: true,
      },
    };
  }

  return {
    ...document,
    themes,
    ...(settings === undefined ? {} : { settings }),
  };
}

export const layer = PolicyApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: stage === "prod" ? "plana-policy-api" : `plana-policy-api-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      observability: POLICY_WORKER_OBSERVABILITY,
      ...(stage === "prod" ? { domain: POLICY_PROD_DOMAIN, workersDev: false } : {}),
    })),
  ),
  Effect.gen(function* () {
    const orgPolicyObjects = yield* OrgPolicyObject.OrgPolicyObject;
    // The relay's Clerk values: admins send the same JWT-template token the relay accepts.
    const verifyClerkToken = makeClerkTokenVerifier({
      key: yield* Config.schema(
        Schema.RedactedFromValue(Schema.NonEmptyString),
        "CLERK_SECRET_KEY",
      ).pipe(
        Config.map((secretKey) => ({ secretKey })),
        Config.orElse(() =>
          Config.schema(Schema.RedactedFromValue(Schema.NonEmptyString), "CLERK_JWT_KEY").pipe(
            Config.map((jwtKey) => ({ jwtKey })),
          ),
        ),
      ),
      audience: yield* Config.NonEmptyString("CLERK_JWT_AUDIENCE"),
    });
    const policySigningKey = yield* nonEmptyRedactedConfig("PLANA_POLICY_SIGNING_KEY");
    const readToken = yield* nonEmptyRedactedConfig("PLANA_POLICY_READ_TOKEN");
    const orgTokens = yield* parseOrgTokens(
      yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS")),
    );
    const executorMcpToken = yield* nonEmptyRedactedConfig("T3CODE_WORKSPACE_MCP_TOKEN");
    const executorMcpUrl = Option.getOrElse(
      yield* nonEmptyStringConfig("PLANA_EXECUTOR_MCP_URL"),
      () => DEFAULT_EXECUTOR_MCP_URL,
    );
    const executorOverlay = Option.isSome(executorMcpToken)
      ? { url: executorMcpUrl.trim(), token: Redacted.value(executorMcpToken.value).trim() }
      : undefined;

    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const backupTokenKey = yield* nonEmptyRedactedConfig("PLANA_SANDBOX_BACKUP_KEY");
    const backupConfig: PolicyHttp.PolicyHttpBackupConfig | undefined = Option.isSome(
      backupTokenKey,
    )
      ? {
          tokenKey: backupTokenKey.value,
          getParentCredentials: (yield* Cloudflare.R2.S3Credentials(
            yield* Cloudflare.R2.Bucket.ref("PlanaSandboxBackups", { stack: "PlanaSandboxWake" }),
            { access: "read-write" },
          )).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
        }
      : undefined;

    const enabledAiGatewayProviders = yield* PlanaAiGateway.EnabledAiGatewayProviders;
    const aiGatewayBindings = enabledAiGatewayProviders.includes("anthropic")
      ? yield* Effect.gen(function* () {
          const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
          const aiGatewayRunToken = yield* PlanaAiGateway.PlanaAiGatewayRunToken;
          return {
            accountId: yield* aiGateway.accountId,
            gatewayId: yield* aiGateway.gatewayId,
            token: yield* aiGatewayRunToken.value,
          };
        })
      : undefined;

    const appLayer = PolicyControlPlane.layer.pipe(
      Layer.provide(OrgPolicyObject.layerPolicyStorage(orgPolicyObjects, runtimeContext)),
    );

    const overlayReadPolicy = Effect.fn("PolicyWorker.overlayReadPolicy")(function* (input: {
      readonly orgId: string;
      readonly document: ManagedPolicyDocument;
    }) {
      const withOverlay = applyPlanaReadOverlay(
        input.document,
        executorOverlay === undefined ? {} : { executor: executorOverlay },
      );
      if (aiGatewayBindings === undefined) {
        return withOverlay;
      }
      const [accountId, gatewayId, token] = yield* Effect.all([
        aiGatewayBindings.accountId,
        aiGatewayBindings.gatewayId,
        aiGatewayBindings.token,
      ]).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
      return PlanaAiGateway.applyAiGatewayPolicy(withOverlay, {
        accountId,
        gatewayId,
        gatewayToken: Redacted.value(token),
        orgId: input.orgId,
      });
    });

    const fetch = PolicyHttp.layer({
      verifyClerkToken,
      policySigningKey: Option.getOrUndefined(policySigningKey),
      readToken: Option.getOrUndefined(readToken),
      orgTokens,
      overlayReadPolicy,
      backup: backupConfig,
    }).pipe(
      Layer.provide(appLayer),
      HttpRouter.toHttpEffect,
      // Org ids may be up to 128 characters; the router's default cap of 100 would 404 them.
      Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: 512 }),
    );

    return { fetch };
  }).pipe(Effect.provide(OrgPolicyObject.layerObject)),
);

export default layer;
