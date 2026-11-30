import {
  AuthKinChatScope,
  KinAppRpcs,
  KinChatError,
  sessionGrantsScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
  type AssetResource,
  type ClientSurface,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RpcGroup from "effect/rpc/RpcGroup";

import packageJson from "../../package.json" with { type: "json" };
import { isKinAttachmentId } from "../attachmentStore.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { KinIdentity } from "./chat/KinIdentity.ts";
import * as ClientBuilds from "./clientBuilds.ts";
import { KinServer } from "./KinServer.ts";

export const TOO_OLD =
  "This Kin app is too old for this company's Kin. Update the Kin app, then open it again.";

/** The host's release configuration, read once at start. Nothing in Kin writes it. */
export interface KinAppRequirementSettings {
  readonly minimumLevel: number | null;
  readonly ios: string | null;
  readonly android: string | null;
}

/** What the connecting socket says about its app. */
export interface KinAppClient {
  readonly surface?: ClientSurface;
  readonly os?: string;
  readonly kinLevel?: number;
}

export interface KinAppConnection {
  readonly client: KinAppClient;
  readonly requirement: KinAppRequirementSettings;
}

const MAX_LEVEL = 1_000_000;

const positiveLevel = (raw: string) => {
  const level = Number(raw);
  return /^\d{1,7}$/.test(raw) && level >= 1 && level <= MAX_LEVEL ? level : null;
};

const httpsLink = (raw: string) => (URL.parse(raw)?.protocol === "https:" ? raw : null);

const setting = Effect.fn("KinAppRequirement.setting")(function* <A>(
  name: string,
  parse: (raw: string) => A | null,
  expected: string,
) {
  const raw = yield* Config.String(name).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const trimmed = Option.getOrElse(raw, () => "").trim();
  if (trimmed === "") return null;
  const value = parse(trimmed);
  // A typo must never lock every phone out, so it reads as unset.
  if (value === null) yield* Effect.logWarning(`${name} is not ${expected}; treating it as unset.`);
  return value;
});

/** Reads `KIN_MIN_PHONE_LEVEL`, `KIN_PHONE_UPDATE_LINK_IOS` and `KIN_PHONE_UPDATE_LINK_ANDROID`. */
export const loadAppRequirement = Effect.fn("KinAppRequirement.load")(function* () {
  return {
    minimumLevel: yield* setting(
      "KIN_MIN_PHONE_LEVEL",
      positiveLevel,
      `a whole number from 1 to ${MAX_LEVEL}`,
    ),
    ios: yield* setting("KIN_PHONE_UPDATE_LINK_IOS", httpsLink, "an https link"),
    android: yield* setting("KIN_PHONE_UPDATE_LINK_ANDROID", httpsLink, "an https link"),
  } satisfies KinAppRequirementSettings;
});

/** Only a phone is gated: the host serves web Kin itself, and the desktop app loads that. */
export const gateFor = (connection: KinAppConnection | undefined): "open" | "tooOld" => {
  const minimum = connection?.requirement.minimumLevel ?? null;
  if (minimum === null || connection?.client.surface !== "mobile") return "open";
  const level = connection.client.kinLevel;
  return level === undefined || level < minimum ? "tooOld" : "open";
};

/** The refusal every Kin group, and a Kin file's URL, gives a gated phone. */
export const tooOld = new EnvironmentAuthorizationError({
  message: TOO_OLD,
  ...authScopeRequiredResponse(AuthKinChatScope),
});

/** A gated phone gets no new URL for a Kin file either. Other files are not Kin's to gate. */
export const gateKinFile = (connection: KinAppConnection | undefined, resource: AssetResource) =>
  resource._tag === "attachment" &&
  isKinAttachmentId(resource.attachmentId) &&
  gateFor(connection) === "tooOld"
    ? Effect.fail(tooOld)
    : Effect.void;

/** Answered to a gated phone too: `kin.app.requirement` tells it to update, `kin.orgs.list` finds its host. */
export const NEVER_GATED: ReadonlySet<string> = new Set(["kin.app.requirement", "kin.orgs.list"]);

const group = RpcGroup.make(...KinAppRpcs);

const disabled = new KinChatError({
  reason: "disabled",
  message: "Kin is not running on this host.",
});
const unavailable = new KinChatError({ reason: "unavailable", message: "Kin is unavailable." });

export const makeKinAppHandlers = Effect.fn("makeKinAppHandlers")(function* (
  connection: KinAppConnection | undefined,
) {
  const kin = yield* Effect.serviceOption(KinServer);
  const requirement = connection?.requirement ?? { minimumLevel: null, ios: null, android: null };
  const os = connection?.client.os;
  return group.of({
    "kin.app.requirement": () =>
      Effect.succeed({
        minimumLevel: requirement.minimumLevel,
        link: os === "iOS" ? requirement.ios : os === "Android" ? requirement.android : null,
        hostVersion: packageJson.version,
      }),
    "kin.app.builds": Effect.fn("KinApp.builds")(function* () {
      const services = Option.flatMap(kin, (server) => server.services);
      if (Option.isNone(services)) return yield* disabled;
      const minimum = requirement.minimumLevel;
      const phones = yield* Effect.gen(function* () {
        const { orgId } = (yield* KinIdentity).owner;
        return yield* ClientBuilds.phones({ orgId });
      }).pipe(
        Effect.provideContext(services.value),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read Kin's phone builds", cause).pipe(
            Effect.andThen(Effect.fail(unavailable)),
          ),
        ),
      );
      return {
        minimumLevel: minimum,
        links: { ios: requirement.ios !== null, android: requirement.android !== null },
        phones: phones.map((phone) => ({
          person: phone.person,
          os: phone.os,
          version: phone.build,
          level: phone.kin_level,
          lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(phone.last_seen_at)),
          below: minimum !== null && (phone.kin_level === null || phone.kin_level < minimum),
        })),
      };
    }),
  });
});

/** Records the build a Kin session connects with, under the person Kin resolves it to. */
export const recordClientBuild = Effect.fn("KinAppRequirement.recordClientBuild")(function* (
  session: AuthenticatedSession,
  client: {
    readonly surface?: ClientSurface;
    readonly appVersion?: string;
    readonly clientOs?: string;
    readonly kinLevel?: number;
  },
) {
  // The check every Kin request passes: an owner's standard pairing holds no literal `kin:chat`.
  if (!sessionGrantsScope({ authenticated: true, permissions: session.scopes }, AuthKinChatScope))
    return;
  const services = Option.flatMap(yield* Effect.serviceOption(KinServer), (kin) => kin.services);
  if (Option.isNone(services)) return;
  yield* Effect.gen(function* () {
    const [person] = yield* (yield* KinIdentity).resolve(session);
    // Stamped on Kin's clock, as `olderThan` reads it: a dev play-test's moved clock too.
    const at = yield* Clock.currentTimeMillis;
    yield* ClientBuilds.seen({
      sessionId: session.sessionId,
      surface:
        client.surface === undefined || client.surface === "cli" ? "unknown" : client.surface,
      build: client.appVersion ?? "unknown",
      ...(client.clientOs === undefined ? {} : { os: client.clientOs }),
      ...(client.kinLevel === undefined ? {} : { kinLevel: client.kinLevel }),
      ...(person === undefined ? {} : { personId: person.personId }),
      at,
    });
  }).pipe(
    Effect.provideContext(services.value),
    Effect.catchCause((cause) => Effect.logWarning("Could not record Kin client build", cause)),
  );
});
