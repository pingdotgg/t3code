/**
 * The relay's delivery id, receive time and trace context arrive as plain
 * headers, and the webhook URL can also be called directly, so they are only
 * trusted alongside a proof the relay signed with its mint key. A request
 * without a valid proof is handled as a direct request.
 */
import { RelayHookDeliveryProofPayload } from "@t2code/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_HOOK_DELIVERY_HEADER,
  RELAY_HOOK_DELIVERY_TYP,
} from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudMintKeys from "../cloud/CloudMintKeys.ts";
import { RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

/** Covers the relay's 24-hour hold plus a margin. */
const MAX_PROOF_AGE = "25 hours";

const text = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

/**
 * `Relay`: a delivery the relay signed. `Direct`: no valid relay proof, so the request is handled
 * as a direct call. `Unavailable`: the proof names a key this environment cannot check yet, so the
 * relay should deliver again rather than lose the delivery id and receive time.
 */
export type RelayDelivery =
  | { readonly _tag: "Relay"; readonly deliveryId: string; readonly receivedAt: string }
  | { readonly _tag: "Direct" }
  | { readonly _tag: "Unavailable" };

const direct = { _tag: "Direct" } as const;
const isMintKeyMissing = Schema.is(EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError);

export class RelayDeliveryProof extends Context.Service<
  RelayDeliveryProof,
  {
    readonly verify: (input: {
      readonly headers: Readonly<Record<string, string>>;
      readonly hookId: string;
    }) => Effect.Effect<RelayDelivery>;
  }
>()("@t2code/cli/scheduledTasks/RelayDeliveryProof") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const mintKeys = yield* CloudMintKeys.CloudMintKeys;
  const verify: RelayDeliveryProof["Service"]["verify"] = Effect.fn("webhook.verifyRelayDelivery")(
    function* (input) {
      const proof = input.headers[RELAY_HOOK_DELIVERY_HEADER];
      const deliveryId = input.headers["x-t3-relay-delivery-id"];
      const receivedAt = input.headers["x-t3-relay-received-at"];
      if (proof === undefined || deliveryId === undefined || receivedAt === undefined) {
        return direct;
      }
      const issuer = Option.orElse(text(yield* secrets.get(RELAY_ISSUER_SECRET)), () =>
        Option.none<string>(),
      );
      const relayUrl = text(yield* secrets.get(RELAY_URL_SECRET));
      const relayIssuer = Option.isSome(issuer) ? issuer : relayUrl;
      if (Option.isNone(relayIssuer)) return direct;
      const environmentId = yield* environment.getEnvironmentId;
      const payload = yield* mintKeys.verify(RelayHookDeliveryProofPayload, {
        token: proof,
        typ: RELAY_HOOK_DELIVERY_TYP,
        issuer: normalizeRelayIssuer(relayIssuer.value),
        audience: `t2-env:${environmentId}`,
        maxTokenAge: MAX_PROOF_AGE,
      });
      if (payload._tag === "Unavailable") return payload;
      // The proof must name exactly this delivery, so it cannot be lifted onto another one.
      if (
        payload._tag === "Rejected" ||
        payload.claims.environmentId !== environmentId ||
        payload.claims.deliveryId !== deliveryId ||
        payload.claims.receivedAt !== receivedAt ||
        payload.claims.hookId !== input.hookId
      ) {
        return direct;
      }
      return { _tag: "Relay", deliveryId, receivedAt } as const;
    },
    // Unlinked hosts take the webhook directly; any other failure means "cannot tell yet".
    Effect.catch((error): Effect.Effect<RelayDelivery> =>
      Effect.succeed(isMintKeyMissing(error) ? direct : { _tag: "Unavailable" }),
    ),
  );
  return RelayDeliveryProof.of({ verify });
});

export const layer = Layer.effect(RelayDeliveryProof, make).pipe(
  Layer.provide(CloudMintKeys.layer),
);
