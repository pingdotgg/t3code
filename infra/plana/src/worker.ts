import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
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
import * as PolicyCrypto from "./crypto.ts";
import * as PlanaDbResources from "./db.ts";
import * as PolicyHttp from "./http.ts";
import * as PolicyControlPlane from "./service.ts";

const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";
// Keep console/exception logs without recording per-request invocation URLs/headers.
const POLICY_WORKER_OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false },
} as const;

export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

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
      // Co-locate with PlanetScale eu-central so Postgres queries stay in EU.
      placement: { region: "aws:eu-central-1" as const },
      observability: POLICY_WORKER_OBSERVABILITY,
      ...(stage === "prod" ? { domain: POLICY_PROD_DOMAIN, workersDev: false } : {}),
    })),
  ),
  Effect.gen(function* () {
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(
      yield* PlanaDbResources.PlanaHyperdrive,
    );
    // Named statements collide behind Hyperdrive transaction pooling; use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });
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
    const readToken = Option.filter(
      yield* Config.option(Config.Redacted("PLANA_POLICY_READ_TOKEN")),
      (value) => Redacted.value(value).trim().length > 0,
    );
    const policySigningKey = Option.filter(
      yield* Config.option(Config.Redacted("PLANA_POLICY_SIGNING_KEY")),
      (value) => Redacted.value(value).trim().length > 0,
    );
    const orgTokensRaw = yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS"));
    const executorMcpToken = Option.filter(
      yield* Config.option(Config.Redacted("T3CODE_WORKSPACE_MCP_TOKEN")),
      (value) => Redacted.value(value).trim().length > 0,
    );
    const executorMcpUrl = Option.getOrElse(
      Option.filter(
        yield* Config.option(Config.String("PLANA_EXECUTOR_MCP_URL")),
        (value) => value.trim().length > 0,
      ),
      () => DEFAULT_EXECUTOR_MCP_URL,
    );
    const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
    const aiGatewayRunToken = yield* PlanaAiGateway.PlanaAiGatewayRunToken;
    const aiGatewayAccountId = yield* aiGateway.accountId;
    const aiGatewayId = yield* aiGateway.gatewayId;
    const aiGatewayToken = yield* aiGatewayRunToken.value;
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const enabledAiGatewayProviders = yield* PlanaAiGateway.EnabledAiGatewayProviders;

    const appLayer = PolicyControlPlane.layerPostgres.pipe(
      Layer.provide(Layer.succeed(PolicyControlPlane.PlanaDb, db)),
      Layer.provideMerge(PolicyCrypto.layer()),
    );

    const executorOverlay = Option.isSome(executorMcpToken)
      ? { url: executorMcpUrl.trim(), token: Redacted.value(executorMcpToken.value).trim() }
      : undefined;

    const overlayReadPolicy = Effect.fn("PolicyWorker.overlayReadPolicy")(function* (input: {
      readonly orgId: string;
      readonly document: ManagedPolicyDocument;
    }) {
      let next = applyPlanaReadOverlay(
        input.document,
        executorOverlay === undefined ? {} : { executor: executorOverlay },
      );
      if (enabledAiGatewayProviders.length > 0) {
        const [accountId, gatewayId, token] = yield* Effect.all([
          aiGatewayAccountId,
          aiGatewayId,
          aiGatewayToken,
        ]).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
        next = PlanaAiGateway.applyAiGatewayPolicy(
          next,
          {
            accountId,
            gatewayId,
            gatewayToken: Redacted.value(token),
            orgId: input.orgId,
          },
          enabledAiGatewayProviders,
        );
      }
      return next;
    });

    const fetch = PolicyHttp.layer({
      verifyClerkToken,
      readToken: Option.getOrUndefined(readToken),
      policySigningKey: Option.getOrUndefined(policySigningKey),
      orgTokens: yield* parseOrgTokens(orgTokensRaw),
      overlayReadPolicy,
    }).pipe(
      Layer.provide(appLayer),
      HttpRouter.toHttpEffect,
      // Org ids may fill the 128-character column; the router's default cap of 100 would 404 them.
      Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: 512 }),
    );

    return { fetch };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
);

export default layer;
