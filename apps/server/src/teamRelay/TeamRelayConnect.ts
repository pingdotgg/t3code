/**
 * Lets a phone in through the Team Relay (docs/internals/23_mobile-account.md): the phone signs with
 * its Nostr key, the relay says whether that key is this server's own person, and the phone gets a
 * one-use credential bound to its DPoP key.
 */
import {
  TeamRelayConnectRequest,
  type TeamRelayConnectResponse,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkNip98, NIP98_REPLAY_MARKER_PREFIX } from "./nip98Check.ts";
import * as TeamRelay from "./TeamRelay.ts";

export class TeamRelayConnectSignatureError extends Schema.TaggedError<TeamRelayConnectSignatureError>()(
  "TeamRelayConnectSignatureError",
  {
    reason: Schema.Literals([
      "missing",
      "malformed",
      "signature",
      "time",
      "url",
      "method",
      "body",
      "replay",
    ]),
  },
) {
  override get message(): string {
    return "The request signature was not accepted.";
  }
}

export class TeamRelayConnectRequestError extends Schema.TaggedError<TeamRelayConnectRequestError>()(
  "TeamRelayConnectRequestError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The connect request was not understood.";
  }
}

/** The relay did not say the key is this server's own person; `cause` is set when it gave no answer. */
export class TeamRelayConnectRefusedError extends Schema.TaggedError<TeamRelayConnectRefusedError>()(
  "TeamRelayConnectRefusedError",
  { cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.cause === undefined
      ? "This computer belongs to someone else's account."
      : "This computer could not check your account with Ping.";
  }
}

export class TeamRelayConnectInternalError extends Schema.TaggedError<TeamRelayConnectInternalError>()(
  "TeamRelayConnectInternalError",
  { operation: Schema.Literals(["record-signature", "read-settings"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return "This computer could not finish connecting.";
  }
}

export type TeamRelayConnectError =
  | TeamRelayConnectSignatureError
  | TeamRelayConnectRequestError
  | TeamRelayConnectRefusedError
  | TeamRelayConnectInternalError
  | ManagedLimits.ManagedPolicyRefusedError
  | EnvironmentAuth.ServerAuthInternalError;

export class TeamRelayConnect extends Context.Service<
  TeamRelayConnect,
  {
    readonly connect: (request: {
      readonly authorization: string | undefined;
      /** The URL the phone called, tunnel prefix included. */
      readonly url: string;
      readonly method: string;
      readonly body: Uint8Array;
    }) => Effect.Effect<TeamRelayConnectResponse, TeamRelayConnectError>;
  }
>()("t3/teamRelay/TeamRelayConnect") {}

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamRelayConnectRequest));
const isMine = Schema.is(Schema.Struct({ mine: Schema.Literal(true) }));

const make = Effect.gen(function* () {
  const teamRelay = yield* TeamRelay.TeamRelay;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const policy = yield* ManagedPolicy.ManagedPolicy;

  const connect: TeamRelayConnect["Service"]["connect"] = Effect.fn("TeamRelayConnect.connect")(
    function* (request) {
      if (!ManagedLimits.allowsConnect(policy)) return yield* ManagedLimits.refuseConnect(policy);
      const now = yield* Clock.currentTimeMillis;
      const signature = checkNip98(request.authorization, request, Math.floor(now / 1000));
      if (!signature.ok)
        return yield* new TeamRelayConnectSignatureError({ reason: signature.reason });
      const { clientProofKeyThumbprint } = yield* decodeRequest(
        new TextDecoder().decode(request.body),
      ).pipe(Effect.mapError((cause) => new TeamRelayConnectRequestError({ cause })));

      const answer = yield* teamRelay
        .call("teamrelay.ismykey", [signature.pubkey])
        .pipe(Effect.mapError((cause) => new TeamRelayConnectRefusedError({ cause })));
      if (!isMine(answer)) return yield* new TeamRelayConnectRefusedError({});

      // Recorded after the relay's answer: anyone can sign with a fresh key, and each record is a file.
      yield* secrets
        .create(`${NIP98_REPLAY_MARKER_PREFIX}${signature.eventId}`, new Uint8Array())
        .pipe(
          Effect.mapError((cause) =>
            ServerSecretStore.isSecretAlreadyExistsError(cause)
              ? new TeamRelayConnectSignatureError({ reason: "replay" })
              : new TeamRelayConnectInternalError({ operation: "record-signature", cause }),
          ),
        );

      const { requireConnectDeviceApproval } = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) => new TeamRelayConnectInternalError({ operation: "read-settings", cause }),
        ),
      );
      const issued = yield* auth.issueConnectCredential({
        proofKeyThumbprint: clientProofKeyThumbprint,
        requireApproval: requireConnectDeviceApproval,
      });
      return {
        environmentId: yield* environment.getEnvironmentId,
        credential: issued.credential,
        expiresAt: DateTime.formatIso(issued.expiresAt),
      };
    },
  );
  return TeamRelayConnect.of({ connect });
});

export const layer = Layer.effect(TeamRelayConnect, make);
