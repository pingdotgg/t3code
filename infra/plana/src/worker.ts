import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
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
import * as PlanaDbResources from "./db.ts";
import { layer as policyHttpLayer, type OrgScopedTokens } from "./http.ts";
import { PlanaDb, PolicyKek, layerPostgres } from "./service.ts";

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
      read: Schema.optional(Schema.NonEmptyString),
      admin: Schema.optional(Schema.NonEmptyString),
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
  const entries: Record<string, OrgScopedTokens> = {};
  for (const [orgId, tokens] of Object.entries(decoded.value)) {
    entries[orgId] = {
      ...(tokens.read === undefined ? {} : { read: Redacted.make(tokens.read) }),
      ...(tokens.admin === undefined ? {} : { admin: Redacted.make(tokens.admin) }),
    };
  }
  return entries;
});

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
    const kek = yield* Config.Redacted("PLANA_POLICY_KEK");
    // The relay's Clerk values: admins send the same JWT-template token the relay accepts.
    const verifyClerkToken = makeClerkTokenVerifier({
      key: yield* Config.Redacted("CLERK_SECRET_KEY").pipe(
        Config.map((secretKey) => ({ secretKey })),
        Config.orElse(() =>
          Config.Redacted("CLERK_JWT_KEY").pipe(Config.map((jwtKey) => ({ jwtKey }))),
        ),
      ),
      audience: yield* Config.NonEmptyString("CLERK_JWT_AUDIENCE"),
    });
    const readToken = yield* Config.option(Config.Redacted("PLANA_POLICY_READ_TOKEN"));
    const orgTokensRaw = yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS"));
    const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
    const aiGatewayRunToken = yield* PlanaAiGateway.PlanaAiGatewayRunToken;
    const aiGatewayAccountId = yield* aiGateway.accountId;
    const aiGatewayId = yield* aiGateway.gatewayId;
    const aiGatewayToken = yield* aiGatewayRunToken.value;
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const rawAiGatewayProviders = yield* Config.option(Config.String("PLANA_AI_GATEWAY_PROVIDERS"));
    const enabledAiGatewayProviders = yield* PlanaAiGateway.resolveEnabledAiGatewayProviders(
      Option.getOrUndefined(rawAiGatewayProviders),
    ).pipe(Effect.orDie);

    const dbLayer = Layer.succeed(PlanaDb, db);
    const appLayer = layerPostgres.pipe(
      Layer.provide([dbLayer, Layer.succeed(PolicyKek, { kek, keyVersion: 1 })]),
    );

    const overlayReadPolicy =
      enabledAiGatewayProviders.length === 0
        ? undefined
        : Effect.fn("PolicyWorker.overlayReadPolicy")(function* (input: {
            readonly orgId: string;
            readonly document: Parameters<typeof PlanaAiGateway.applyAiGatewayPolicy>[0];
          }) {
            const [accountId, gatewayId, token] = yield* Effect.all([
              aiGatewayAccountId,
              aiGatewayId,
              aiGatewayToken,
            ]).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
            return PlanaAiGateway.applyAiGatewayPolicy(
              input.document,
              {
                accountId,
                gatewayId,
                gatewayToken: Redacted.value(token),
                orgId: input.orgId,
              },
              enabledAiGatewayProviders,
            );
          });

    const fetch = policyHttpLayer({
      verifyClerkToken,
      readToken: Option.getOrUndefined(readToken),
      orgTokens: yield* parseOrgTokens(orgTokensRaw),
      overlayReadPolicy,
    }).pipe(
      Layer.provide(appLayer),
      HttpRouter.toHttpEffect,
      // User ids travel as path params; the router's default 100-character cap would 404 long ones.
      Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: 512 }),
    );

    return { fetch };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
);

export default layer;
