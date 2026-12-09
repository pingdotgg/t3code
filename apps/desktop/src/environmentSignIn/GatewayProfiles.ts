import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import {
  type GatewayCookie,
  gatewayCookieHeader,
  gatewayHttpUrl,
  type GatewaySetCookie,
  parseGatewaySetCookie,
} from "./gatewayRequests.ts";

const SIGN_IN_TIMEOUT = "5 minutes";

export class GatewayProfileError extends Schema.TaggedError<GatewayProfileError>()(
  "GatewayProfileError",
  {
    reason: Schema.Literals(["not-an-https-origin", "unknown-profile", "another-origin"]),
  },
) {
  override get message(): string {
    return {
      "not-an-https-origin": "A gateway sign-in needs one HTTPS origin.",
      "unknown-profile": "That gateway sign-in profile does not exist.",
      "another-origin": "A gateway sign-in profile only ever reaches the origin it was opened for.",
    }[this.reason];
  }
}

/** The browser behind a profile: its cookie store and its sign-in window. */
export class GatewayProfileBrowser extends Context.Service<
  GatewayProfileBrowser,
  {
    readonly cookies: (profileId: string, url: string) => Promise<ReadonlyArray<GatewayCookie>>;
    readonly setCookie: (profileId: string, cookie: GatewaySetCookie) => Promise<void>;
    /** Deletes everything the profile stored. */
    readonly clear: (profileId: string) => Effect.Effect<void>;
    /**
     * Shows `returnUrl` in the profile until its own origin serves it, or the person closes the
     * window. Interrupting it closes the window.
     */
    readonly signIn: (input: {
      readonly profileId: string;
      readonly returnUrl: string;
    }) => Effect.Effect<"returned" | "cancelled">;
  }
>()("@t3tools/desktop/environmentSignIn/GatewayProfiles/GatewayProfileBrowser") {}

export class GatewayProfiles extends Context.Service<
  GatewayProfiles,
  {
    /** Opens an empty profile that only ever reaches `origin`. */
    readonly begin: (origin: string) => Effect.Effect<string, GatewayProfileError>;
    readonly present: (
      profileId: string,
      returnUrl: string,
    ) => Effect.Effect<"returned" | "cancelled", GatewayProfileError>;
    readonly discard: (profileId: string) => Effect.Effect<void>;
    readonly list: Effect.Effect<ReadonlyArray<string>>;
    /** Whether a profile carries the app window's requests to this address. */
    readonly owns: (url: string) => boolean;
    /** The cookies a request to an owned address takes with it. */
    readonly cookieHeaderFor: (url: string) => Promise<string | undefined>;
    /** Keeps what a response from an owned address set, in its profile. */
    readonly storeCookies: (url: string, setCookies: ReadonlyArray<string>) => Promise<void>;
  }
>()("@t3tools/desktop/environmentSignIn/GatewayProfiles") {}

const StoredProfiles = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ profileId: Schema.String, origin: Schema.String })),
);
const decodeStoredProfiles = Schema.decodeUnknownEffect(StoredProfiles);
const encodeStoredProfiles = Schema.encodeEffect(StoredProfiles);

/** @public */
export const make = Effect.gen(function* () {
  const browser = yield* GatewayProfileBrowser;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const clock = yield* Clock.Clock;
  const storePath = path.join(environment.stateDir, "gateway-profiles.json");

  // In the order they were opened. A host's requests ride the newest profile for its origin:
  // the one a person is signing in with, or the only one.
  const origins = new Map<string, string>(
    yield* fileSystem.readFileString(storePath).pipe(
      Effect.flatMap(decodeStoredProfiles),
      Effect.map((stored) => stored.map((profile) => [profile.profileId, profile.origin] as const)),
      // No file yet, or one this build cannot read: no profiles, and no saved route passes.
      Effect.orElseSucceed(() => []),
    ),
  );
  const presenting = new Map<string, Deferred.Deferred<"returned" | "cancelled">>();

  const save = Effect.gen(function* () {
    const encoded = yield* encodeStoredProfiles(
      [...origins].map(([profileId, origin]) => ({ profileId, origin })),
    );
    const temporary = `${storePath}.${yield* random.uuidV4()}.tmp`;
    yield* fileSystem.makeDirectory(path.dirname(storePath), { recursive: true });
    yield* fileSystem
      .writeFileString(temporary, encoded)
      .pipe(
        Effect.andThen(fileSystem.rename(temporary, storePath)),
        Effect.ensuring(fileSystem.remove(temporary, { force: true }).pipe(Effect.ignore)),
      );
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not save the gateway sign-in profiles.", { cause }),
    ),
  );

  const ownerOf = (url: string) => {
    const target = gatewayHttpUrl(url);
    if (target === null) return undefined;
    let profileId: string | undefined;
    for (const [candidate, origin] of origins) {
      if (origin === target.origin) profileId = candidate;
    }
    return profileId === undefined ? undefined : { profileId, target };
  };

  return GatewayProfiles.of({
    begin: Effect.fn("desktop.gatewayProfiles.begin")(function* (origin) {
      const parsed = URL.parse(origin);
      if (parsed === null || parsed.protocol !== "https:" || parsed.origin !== origin) {
        return yield* new GatewayProfileError({ reason: "not-an-https-origin" });
      }
      const profileId = yield* random.uuidV4().pipe(Effect.orDie);
      origins.set(profileId, origin);
      yield* save;
      return profileId;
    }),
    present: Effect.fn("desktop.gatewayProfiles.present")(function* (profileId, returnUrl) {
      const origin = origins.get(profileId);
      if (origin === undefined)
        return yield* new GatewayProfileError({ reason: "unknown-profile" });
      if (URL.parse(returnUrl)?.origin !== origin) {
        return yield* new GatewayProfileError({ reason: "another-origin" });
      }
      // One window per profile: a second request joins the sign-in already on screen.
      const shown = presenting.get(profileId);
      if (shown !== undefined) return yield* Deferred.await(shown);
      const outcome = yield* Deferred.make<"returned" | "cancelled">();
      presenting.set(profileId, outcome);
      return yield* browser.signIn({ profileId, returnUrl }).pipe(
        Effect.timeoutOption(SIGN_IN_TIMEOUT),
        Effect.map(Option.getOrElse(() => "cancelled" as const)),
        Effect.onExit((exit) =>
          Effect.sync(() => presenting.delete(profileId)).pipe(
            Effect.andThen(
              Deferred.succeed(outcome, exit._tag === "Success" ? exit.value : "cancelled"),
            ),
          ),
        ),
      );
    }),
    discard: Effect.fn("desktop.gatewayProfiles.discard")(function* (profileId) {
      if (!origins.delete(profileId)) return;
      yield* save;
      yield* browser.clear(profileId);
    }),
    list: Effect.sync(() => [...origins.keys()]),
    owns: (url) => ownerOf(url) !== undefined,
    cookieHeaderFor: async (url) => {
      const owner = ownerOf(url);
      return owner === undefined
        ? undefined
        : gatewayCookieHeader(await browser.cookies(owner.profileId, owner.target.href));
    },
    storeCookies: async (url, setCookies) => {
      const owner = ownerOf(url);
      if (owner === undefined) return;
      const nowMs = clock.currentTimeMillisUnsafe();
      await Promise.all(
        setCookies.flatMap((line) => {
          const cookie = parseGatewaySetCookie(line, owner.target, nowMs);
          return cookie === null ? [] : [browser.setCookie(owner.profileId, cookie)];
        }),
      );
    },
  });
});

export const layer = Layer.effect(GatewayProfiles, make);

/** No profiles, so no request rides one. */
export const layerTest = Layer.mock(GatewayProfiles)({
  owns: () => false,
  cookieHeaderFor: () => Promise.resolve(undefined),
  storeCookies: () => Promise.resolve(),
});
