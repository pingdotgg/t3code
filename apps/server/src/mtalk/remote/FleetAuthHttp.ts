import {
  AuthStandardClientScopes,
  MTALK_FLEET_AUTH_EXCHANGE_ROUTE,
  MtalkFleetAuthExchangeRequest,
  MtalkFleetAuthExchangeResponse,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FleetProfileService from "./FleetProfileService.ts";

const NO_STORE = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const decodeRequest = Schema.decodeUnknownEffect(MtalkFleetAuthExchangeRequest);
const encodeResponse = Schema.encodeEffect(Schema.toCodecJson(MtalkFleetAuthExchangeResponse));

const jsonError = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status, headers: NO_STORE });

/**
 * Fork-only direct GitHub-verified pairing exchange (`POST /api/mtalk/fleet-auth/exchange`).
 * Verifies the caller's GitHub OAuth token against `api.github.com/user` matching this
 * server's configured `ownerGithubId`, then mints a short-lived one-time pairing code
 * that the client immediately exchanges via `/oauth/token` for a standard DPoP session.
 */
const makeAuthExchangeRoute = (profile: FleetProfileService.FleetProfileServiceShape) =>
  HttpRouter.add(
    "POST",
    MTALK_FLEET_AUTH_EXCHANGE_ROUTE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rawBody = yield* request.json.pipe(Effect.option);
      if (rawBody._tag === "None") {
        return jsonError(400, "invalid_json", "Expected a JSON request body.");
      }
      const parsed = yield* decodeRequest(rawBody.value).pipe(Effect.option);
      if (parsed._tag === "None") {
        return jsonError(400, "invalid_request", "Missing or invalid githubAccessToken.");
      }

      const verified = yield* profile.verifyOwnerToken(parsed.value.githubAccessToken);
      if (!verified.ok) {
        return jsonError(verified.status, verified.code, verified.message);
      }

      const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const environmentId = yield* serverEnvironment.getEnvironmentId;

      const issued =
        parsed.value.purpose === "peer-link"
          ? yield* environmentAuth
              .issuePairingCredential({
                purpose: "peer-link",
                access: "full-access",
                label: parsed.value.clientLabel ?? `mTalk Fleet Peer (${verified.ownerLogin})`,
              })
              .pipe(Effect.option)
          : yield* environmentAuth
              .createPairingLink({
                scopes: AuthStandardClientScopes,
                ttl: Duration.minutes(2),
                label: parsed.value.clientLabel ?? `mTalk Fleet (${verified.ownerLogin})`,
              })
              .pipe(Effect.option);

      if (issued._tag === "None") {
        return jsonError(500, "pairing_mint_failed", "Failed to mint pairing credential.");
      }

      const payload = yield* encodeResponse({
        environmentId,
        label: issued.value.label ?? "mTalk",
        pairingCode: issued.value.credential,
        expiresAt:
          typeof issued.value.expiresAt === "string"
            ? issued.value.expiresAt
            : DateTime.formatIso(issued.value.expiresAt),
      }).pipe(Effect.option);

      if (payload._tag === "None") {
        return jsonError(500, "encode_failed", "Failed to encode pairing response.");
      }

      return HttpServerResponse.jsonUnsafe(payload.value, { status: 200, headers: NO_STORE });
    }),
  );

export const layer = Layer.unwrap(
  Effect.map(FleetProfileService.FleetProfileService, makeAuthExchangeRoute),
);
