/**
 * Lets a phone in through the Team Relay (docs/internals/23_mobile-account.md): the phone signs with
 * its Nostr key, the relay says whether that key is this server's own person, and the phone gets a
 * one-use credential bound to its DPoP key.
 */
import type { TeamRelayError } from "@t3tools/contracts/teamRelay";
import {
  TeamRelayConnectRequest,
  type TeamRelayConnectResponse,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SharedUserSubscriptionService from "../provider/SharedUserSubscriptionService.ts";
import { userSubjectForEmail } from "../provider/sharedUserIdentity.ts";
import { forkParked } from "../serverActivation.ts";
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

/** The relay did not say the key is this person's phone; `cause` is set when it gave no answer. */
export class TeamRelayConnectRefusedError extends Schema.TaggedError<TeamRelayConnectRefusedError>()(
  "TeamRelayConnectRefusedError",
  {
    reason: Schema.Literals(["not-your-phone", "unanswered", "off", "other-environment"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-your-phone":
        return "This computer belongs to someone else's account.";
      case "unanswered":
        return "This computer could not check your account with Ping.";
      case "off":
        return "Phone access is turned off on this computer.";
      case "other-environment":
        return "This request was meant for another computer.";
    }
  }
}

export class TeamRelayConnectInternalError extends Schema.TaggedError<TeamRelayConnectInternalError>()(
  "TeamRelayConnectInternalError",
  {
    operation: Schema.Literals(["record-signature", "read-settings", "phones"]),
    cause: Schema.Defect(),
  },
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
    /** Asks the relay about every phone let in lately, and ends the access of those it disowns. */
    readonly recheckPhones: Effect.Effect<void, TeamRelayConnectError>;
  }
>()("t3/teamRelay/TeamRelayConnect") {}

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamRelayConnectRequest));
/** `mine` alone also covers this person's other servers, and one of those must not open this one. */
const KeyAnswer = Schema.Struct({ mine: Schema.Boolean, phone: Schema.Boolean });
const isKeyAnswer = Schema.is(KeyAnswer);
const isMyPhone = (answer: unknown) => isKeyAnswer(answer) && answer.mine && answer.phone;
/** Shared-server authorization answer from `teamrelay.checktunnelkey`. */
const SharedTunnelKeyAnswer = Schema.Struct({
  allowed: Schema.Boolean,
  owner: Schema.Boolean,
  phone: Schema.Boolean,
  personId: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
});
const isSharedTunnelKeyAnswer = Schema.is(SharedTunnelKeyAnswer);
/** This server's own key was turned away: its person was deactivated, or the key was revoked. */
const isTurnedAway = (error: TeamRelayError) => error.reason === "refused" && error.status === 403;

/**
 * The phones let in lately, so losing the account ends the sessions it opened. Kept on disk:
 * those sessions outlive a restart.
 */
const PHONES_SECRET = "team-relay-phones";
const Phones = Schema.Struct({
  /** The relay that vouched for them. */
  relayUrl: Schema.String,
  phones: Schema.Array(
    Schema.Struct({
      pubkey: Schema.String,
      proofKeyThumbprint: Schema.String,
      connectedAt: Schema.Number,
      /** Session subject minted for this client (`"connect"` when omitted). */
      subject: Schema.optionalKey(Schema.String),
    }),
  ),
});
type Phones = typeof Phones.Type;
const PhonesJson = Schema.fromJsonString(Phones);
const decodePhones = Schema.decodeUnknownEffect(PhonesJson);
const encodePhones = Schema.encodeEffect(PhonesJson);
const RECHECK_EVERY = Duration.minutes(5);
/** Longer than a Connect session lasts, so an older entry has nothing left to end. */
const REMEMBER_FOR = Duration.hours(2);

const make = Effect.gen(function* () {
  const teamRelay = yield* TeamRelay.TeamRelay;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const sharedSubscriptions = yield* Effect.serviceOption(
    SharedUserSubscriptionService.SharedUserSubscriptionService,
  );

  const phonesFailed = (cause: unknown) =>
    new TeamRelayConnectInternalError({ operation: "phones", cause });
  const readSettings = settings.getSettings.pipe(
    Effect.mapError(
      (cause) => new TeamRelayConnectInternalError({ operation: "read-settings", cause }),
    ),
  );
  /** Letting a phone in and ending access take turns, so neither misses the other's phones. */
  const lock = yield* Semaphore.make(1);
  /** Goes up when this server's account changes: an answer about the old one no longer counts. */
  let account = 0;

  const readPhones = secrets.get(PHONES_SECRET).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<Phones>({ relayUrl: "", phones: [] }),
        onSome: (bytes) => decodePhones(new TextDecoder().decode(bytes)),
      }),
    ),
    Effect.mapError(phonesFailed),
  );
  const writePhones = (phones: Phones) =>
    encodePhones(phones).pipe(
      Effect.flatMap((json) => secrets.set(PHONES_SECRET, new TextEncoder().encode(json))),
      Effect.mapError(phonesFailed),
    );
  /** Ends the access of phones `ends` picks. An entry goes only once its sessions have. */
  const endPhones = Effect.fnUntraced(function* (ends: (pubkey: string) => boolean) {
    const now = yield* Clock.currentTimeMillis;
    const known = yield* readPhones;
    const ended = known.phones.filter((phone) => ends(phone.pubkey));
    yield* Effect.forEach(
      ended,
      (phone) =>
        auth.revokeConnectDevice(
          phone.proofKeyThumbprint,
          phone.subject !== undefined ? { subject: phone.subject } : "connect",
        ),
      { discard: true },
    );
    const kept = known.phones.filter(
      (phone) =>
        !ended.includes(phone) && now - phone.connectedAt < Duration.toMillis(REMEMBER_FOR),
    );
    if (kept.length !== known.phones.length) yield* writePhones({ ...known, phones: kept });
  });

  /** Phone access is off, or another relay vouched for the phones on record. */
  const phonesAreStale = Effect.gen(function* () {
    const { teamRelayRemoteAccess, teamRelayUrl } = yield* readSettings;
    return !teamRelayRemoteAccess || (yield* readPhones).relayUrl !== teamRelayUrl.trim();
  });

  const recheckPhones: TeamRelayConnect["Service"]["recheckPhones"] = Effect.gen(function* () {
    const { phones } = yield* readPhones;
    const current = yield* readSettings;
    const envId = yield* environment.getEnvironmentId;
    const disowned = new Set<string>();
    for (const pubkey of new Set(phones.map((phone) => phone.pubkey))) {
      if (current.sharedEnvironment) {
        const answer = yield* teamRelay.call("teamrelay.checktunnelkey", [envId, pubkey]).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              isTurnedAway(error)
                ? {
                    allowed: false,
                    owner: false,
                    phone: false,
                    personId: null,
                    email: null,
                    displayName: null,
                  }
                : null,
            ),
          ),
        );
        if (isSharedTunnelKeyAnswer(answer) && !answer.allowed) disowned.add(pubkey);
      } else {
        const answer = yield* teamRelay
          .call("teamrelay.ismykey", [pubkey])
          .pipe(
            Effect.catch((error) =>
              Effect.succeed(isTurnedAway(error) ? { mine: false, phone: false } : null),
            ),
          );
        // No answer isn't a no: the sessions end by themselves within the hour.
        if (isKeyAnswer(answer) && !isMyPhone(answer)) disowned.add(pubkey);
      }
    }
    yield* Effect.gen(function* () {
      // Also finishes what a failed attempt left when access was turned off or the relay changed.
      const stale = yield* phonesAreStale;
      yield* endPhones((pubkey) => stale || disowned.has(pubkey));
    }).pipe(lock.withPermits(1));
  }).pipe(Effect.withSpan("TeamRelayConnect.recheckPhones"));

  /** Another account, another relay, or phone access turned off: nobody let in before stays. */
  const endOnChange = Stream.mergeAll(
    [
      Stream.succeed("settings" as const),
      teamRelay.accountChanges.pipe(Stream.map(() => "account" as const)),
      settings.streamChanges.pipe(Stream.map(() => "settings" as const)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.runForEach((change) =>
      Effect.gen(function* () {
        if (change === "account") account += 1;
        if (change === "account" || (yield* phonesAreStale)) yield* endPhones(() => true);
      }).pipe(
        lock.withPermits(1),
        Effect.catch((cause) =>
          Effect.logError("Could not end the access of phones let in through the Team Relay", {
            cause,
          }),
        ),
      ),
    ),
  );
  yield* forkParked(endOnChange);
  yield* forkParked(
    recheckPhones.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not check phones with the Team Relay", { cause }),
      ),
      Effect.delay(RECHECK_EVERY),
      Effect.forever,
    ),
  );

  const connect: TeamRelayConnect["Service"]["connect"] = Effect.fn("TeamRelayConnect.connect")(
    function* (request) {
      if (!ManagedLimits.allowsConnect(policy)) return yield* ManagedLimits.refuseConnect(policy);
      const now = yield* Clock.currentTimeMillis;
      const signature = checkNip98(request.authorization, request, Math.floor(now / 1000));
      if (!signature.ok)
        return yield* new TeamRelayConnectSignatureError({ reason: signature.reason });
      const { clientProofKeyThumbprint, environmentId } = yield* decodeRequest(
        new TextDecoder().decode(request.body),
      ).pipe(Effect.mapError((cause) => new TeamRelayConnectRequestError({ cause })));

      if (environmentId !== (yield* environment.getEnvironmentId))
        return yield* new TeamRelayConnectRefusedError({ reason: "other-environment" });

      const settingsSnapshot = yield* readSettings;
      const asked = { account, relayUrl: settingsSnapshot.teamRelayUrl.trim() };
      let sessionSubject: string | undefined;
      let sessionLabel: string | undefined;
      let sharedEmail: string | undefined;
      let sharedDisplayName: string | null | undefined;
      if (settingsSnapshot.sharedEnvironment) {
        const answer = yield* teamRelay
          .call("teamrelay.checktunnelkey", [environmentId, signature.pubkey])
          .pipe(
            Effect.mapError(
              (cause) => new TeamRelayConnectRefusedError({ reason: "unanswered", cause }),
            ),
          );
        if (!isSharedTunnelKeyAnswer(answer) || !answer.allowed || !answer.email) {
          return yield* new TeamRelayConnectRefusedError({ reason: "not-your-phone" });
        }
        sharedEmail = answer.email;
        sharedDisplayName = answer.displayName;
        sessionSubject = userSubjectForEmail(answer.email);
        sessionLabel = answer.displayName
          ? `Team Relay (${answer.displayName})`
          : `Team Relay (${answer.email})`;
      } else {
        const answer = yield* teamRelay
          .call("teamrelay.ismykey", [signature.pubkey])
          .pipe(
            Effect.mapError(
              (cause) => new TeamRelayConnectRefusedError({ reason: "unanswered", cause }),
            ),
          );
        if (!isMyPhone(answer))
          return yield* new TeamRelayConnectRefusedError({ reason: "not-your-phone" });
      }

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

      if (sharedEmail !== undefined && Option.isSome(sharedSubscriptions)) {
        yield* sharedSubscriptions.value.ensureUserProviders({
          email: sharedEmail,
          displayName: sharedDisplayName,
        });
      }

      const issued = yield* Effect.gen(function* () {
        const current = yield* readSettings;
        // Checked here, not only by closing the tunnel: this endpoint also answers on the network.
        if (!current.teamRelayRemoteAccess)
          return yield* new TeamRelayConnectRefusedError({ reason: "off" });
        const relayUrl = current.teamRelayUrl.trim();
        if (asked.account !== account || asked.relayUrl !== relayUrl)
          return yield* new TeamRelayConnectRefusedError({ reason: "not-your-phone" });
        const known = yield* readPhones;
        // Another relay's phones are about to be ended; adding to them would hide that they are.
        if (known.phones.length > 0 && known.relayUrl !== relayUrl) yield* endPhones(() => true);
        const others = (yield* readPhones).phones.filter(
          (phone) => phone.proofKeyThumbprint !== clientProofKeyThumbprint,
        );
        yield* writePhones({
          relayUrl,
          phones: [
            ...others,
            {
              pubkey: signature.pubkey,
              proofKeyThumbprint: clientProofKeyThumbprint,
              connectedAt: now,
              ...(sessionSubject === undefined ? {} : { subject: sessionSubject }),
            },
          ],
        });
        return yield* auth.issueConnectCredential({
          proofKeyThumbprint: clientProofKeyThumbprint,
          requireApproval: current.requireConnectDeviceApproval,
          ...(sessionSubject === undefined ? {} : { subject: sessionSubject }),
          ...(sessionLabel === undefined ? {} : { label: sessionLabel }),
        });
      }).pipe(lock.withPermits(1));
      return {
        environmentId,
        credential: issued.credential,
        expiresAt: DateTime.formatIso(issued.expiresAt),
      };
    },
  );
  return TeamRelayConnect.of({ connect, recheckPhones });
});

export const layer = Layer.effect(TeamRelayConnect, make);
