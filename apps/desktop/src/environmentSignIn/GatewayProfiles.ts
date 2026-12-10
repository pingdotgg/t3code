import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const SIGN_IN_TIMEOUT = "5 minutes";

export class GatewayProfileError extends Schema.TaggedError<GatewayProfileError>()(
  "GatewayProfileError",
  {
    reason: Schema.Literals([
      "not-an-https-origin",
      "unknown-profile",
      "another-origin",
      "not-saved",
      "not-cleared",
    ]),
  },
) {
  override get message(): string {
    return {
      "not-an-https-origin": "A gateway sign-in needs one HTTPS origin.",
      "unknown-profile": "That gateway sign-in profile does not exist.",
      "another-origin": "A gateway sign-in profile only ever reaches the origin it was opened for.",
      "not-saved": "The gateway sign-in profile could not be saved on this device.",
      "not-cleared": "What the gateway sign-in profile stored could not be deleted.",
    }[this.reason];
  }
}

/** The browser behind a profile: its cookie store, its network stack and its sign-in window. */
export class GatewayProfileBrowser extends Context.Service<
  GatewayProfileBrowser,
  {
    /** The `Cookie` header the profile sends to `url`, for a socket opened outside it. */
    readonly cookieHeader: (profileId: string, url: string) => Promise<string | undefined>;
    /** A request on the profile's own network stack, cookies included. Never follows a redirect. */
    readonly fetch: (profileId: string, url: string, init: RequestInit) => Promise<Response>;
    /**
     * A socket on the profile's own network stack: its cookies, the system's proxy and the
     * system's certificates. A refused upgrade, such as a redirect to a login, closes it.
     */
    readonly openSocket: (
      profileId: string,
      url: string,
      protocols: ReadonlyArray<string>,
      handlers: GatewaySocketHandlers,
    ) => GatewayUpstreamSocket;
    /** Deletes everything the profile stored. False when some of it could not be deleted. */
    readonly clear: (profileId: string) => Effect.Effect<boolean>;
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

/** What a request or socket through a profile is given, once it is known to be allowed. */
export interface GatewayProfileUse {
  /** The address as the profile reaches it: HTTPS, on the profile's own origin. */
  readonly url: URL;
  readonly fetch: (init: RequestInit) => Promise<Response>;
  readonly openSocket: (
    protocols: ReadonlyArray<string>,
    handlers: GatewaySocketHandlers,
  ) => GatewayUpstreamSocket;
  readonly cookieHeader: () => Promise<string | undefined>;
  /**
   * Runs `cancel` when the profile is discarded, or at once when it already was. Returns how
   * to stop waiting for that.
   */
  readonly onDiscard: (cancel: () => void) => () => void;
}

export interface GatewaySocketHandlers {
  readonly onOpen: (protocol: string) => void;
  readonly onMessage: (data: string | Uint8Array) => void;
  /** Once, also for an upgrade that was refused: that one closes with 1006. */
  readonly onClose: (code: number, reason: string) => void;
}

export interface GatewayUpstreamSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code?: number, reason?: string) => void;
}

export class GatewayProfiles extends Context.Service<
  GatewayProfiles,
  {
    /** Opens an empty profile that only ever reaches `origin`. Fails unless it is saved. */
    readonly begin: (origin: string) => Effect.Effect<string, GatewayProfileError>;
    readonly present: (
      profileId: string,
      returnUrl: string,
    ) => Effect.Effect<"returned" | "cancelled", GatewayProfileError>;
    /**
     * Ends what is in flight through the profile, stops admitting anything to it and deletes
     * what it stored. Fails when that could not be deleted; the profile then stays listed, so
     * discarding it again retries.
     */
    readonly discard: (profileId: string) => Effect.Effect<void, GatewayProfileError>;
    readonly list: Effect.Effect<ReadonlyArray<string>>;
    /**
     * Admits one request or socket to `url` through a live profile. Undefined for a profile that
     * is gone, or an address off the origin it was opened for.
     */
    readonly use: (profileId: string, url: string) => GatewayProfileUse | undefined;
    /** The one origin a live profile reaches. */
    readonly originOf: (profileId: string) => string | undefined;
  }
>()("@t3tools/desktop/environmentSignIn/GatewayProfiles") {}

const StoredProfiles = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      profileId: Schema.String,
      origin: Schema.String,
      /** Discarded, with stored data that could not be deleted yet. */
      discarded: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
);
const decodeStoredProfiles = Schema.decodeUnknownEffect(StoredProfiles);
const encodeStoredProfiles = Schema.encodeEffect(StoredProfiles);

/** Sockets carry the cookies of the HTTPS address they upgrade from. */
const httpsAddress = (url: string): URL | null => {
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.protocol === "https:" ? parsed : null;
};

/** @public */
export const make = Effect.gen(function* () {
  const browser = yield* GatewayProfileBrowser;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const storePath = path.join(environment.stateDir, "gateway-profiles.json");

  const stored = yield* fileSystem.readFileString(storePath).pipe(
    Effect.flatMap(decodeStoredProfiles),
    // No file yet, or one this build cannot read: no profiles, and no saved route passes.
    Effect.orElseSucceed(() => []),
  );
  // In the order they were opened.
  const origins = new Map(stored.map((profile) => [profile.profileId, profile.origin]));
  // Discarded, with stored data still to delete. Nothing is admitted to these, in this launch
  // or the next.
  const discarded = new Set(
    stored.flatMap((profile) => (profile.discarded === true ? [profile.profileId] : [])),
  );
  const presenting = new Map<string, Deferred.Deferred<"returned" | "cancelled">>();
  // One change to the saved profiles at a time, so the file is never left a change behind.
  const changes = yield* Semaphore.make(1);
  const inUse = new Map<string, Set<() => void>>();

  const save = Effect.gen(function* () {
    const encoded = yield* encodeStoredProfiles(
      [...origins].map(([profileId, origin]) => ({
        profileId,
        origin,
        ...(discarded.has(profileId) ? { discarded: true as const } : {}),
      })),
    );
    const temporary = `${storePath}.${yield* random.uuidV4()}.tmp`;
    yield* fileSystem.makeDirectory(path.dirname(storePath), { recursive: true });
    yield* fileSystem
      .writeFileString(temporary, encoded)
      .pipe(
        Effect.andThen(fileSystem.rename(temporary, storePath)),
        Effect.ensuring(fileSystem.remove(temporary, { force: true }).pipe(Effect.ignore)),
      );
    return true;
  }).pipe(
    Effect.catch((cause) =>
      Effect.as(
        Effect.logWarning("Could not save the gateway sign-in profiles.", { cause }),
        false,
      ),
    ),
  );

  /** The origin of a profile that still admits requests. */
  const live = (profileId: string) =>
    discarded.has(profileId) ? undefined : origins.get(profileId);

  return GatewayProfiles.of({
    begin: Effect.fn("desktop.gatewayProfiles.begin")(function* (origin) {
      const parsed = URL.parse(origin);
      if (parsed === null || parsed.protocol !== "https:" || parsed.origin !== origin) {
        return yield* new GatewayProfileError({ reason: "not-an-https-origin" });
      }
      const profileId = yield* random.uuidV4().pipe(Effect.orDie);
      // A profile this launch knows and the next one would not leaves its route unreachable.
      const saved = yield* changes.withPermits(1)(
        Effect.suspend(() => {
          origins.set(profileId, origin);
          return Effect.tap(save, (saved) =>
            Effect.sync(() => void (saved || origins.delete(profileId))),
          );
        }),
      );
      if (!saved) return yield* new GatewayProfileError({ reason: "not-saved" });
      return profileId;
    }),
    present: Effect.fn("desktop.gatewayProfiles.present")(function* (profileId, returnUrl) {
      const origin = discarded.has(profileId) ? undefined : origins.get(profileId);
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
      const cleared = yield* changes.withPermits(1)(
        Effect.gen(function* () {
          const origin = origins.get(profileId);
          if (origin === undefined) return true;
          // What is in flight through the profile ends with it, and nothing new starts.
          discarded.add(profileId);
          for (const cancel of inUse.get(profileId) ?? []) cancel();
          inUse.delete(profileId);
          // Marked on disk before anything is deleted, so a launch after a failure below
          // still refuses it. Forgotten only once its data is gone and that is saved too.
          yield* save;
          if (!(yield* browser.clear(profileId))) return false;
          origins.delete(profileId);
          discarded.delete(profileId);
          if (yield* save) return true;
          origins.set(profileId, origin);
          discarded.add(profileId);
          return false;
        }),
      );
      if (!cleared) return yield* new GatewayProfileError({ reason: "not-cleared" });
    }),
    list: Effect.sync(() => [...origins.keys()]),
    use: (profileId, url) => {
      const target = httpsAddress(url);
      if (target === null || live(profileId) !== target.origin) return undefined;
      return {
        url: target,
        fetch: (init) => browser.fetch(profileId, target.href, init),
        openSocket: (protocols, handlers) => {
          const address = new URL(target);
          address.protocol = "wss:";
          return browser.openSocket(profileId, address.href, protocols, handlers);
        },
        cookieHeader: () => browser.cookieHeader(profileId, target.href),
        onDiscard: (cancel) => {
          // Discarded while its caller was still setting up: there is nobody left to tell it.
          if (live(profileId) === undefined) {
            cancel();
            return () => undefined;
          }
          const cancels = inUse.get(profileId) ?? new Set();
          inUse.set(profileId, cancels.add(cancel));
          return () => void cancels.delete(cancel);
        },
      };
    },
    originOf: live,
  });
});

export const layer = Layer.effect(GatewayProfiles, make);

/** No profiles, so nothing passes through one. */
export const layerTest = Layer.mock(GatewayProfiles)({
  use: () => undefined,
  originOf: () => undefined,
});
