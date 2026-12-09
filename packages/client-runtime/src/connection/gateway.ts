import type { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";
import { connectionRoutes } from "./routes.ts";

/**
 * What a platform supplies so a route can pass a company gateway. A profile is an isolated
 * browser session on this device, pinned to one HTTPS origin: the gateway's sign-in view, its
 * requests and its sockets all use it and nothing else does. Nothing here reads a cookie; the
 * platform keeps the gateway's sign-in and attaches it itself.
 */
export interface GatewayPlatform {
  /** Opens an empty profile for `origin` and names it. */
  readonly begin: (origin: string) => Promise<string>;
  /**
   * Shows the gateway's own sign-in in the profile, starting at `returnUrl`, until `returnUrl`
   * is served by its own origin or the person closes the view. Only ever called for a person
   * who asked to sign in.
   */
  readonly present: (profileId: string, returnUrl: string) => Promise<"returned" | "cancelled">;
  /** Deletes the profile and everything the gateway stored in it. */
  readonly discard: (profileId: string) => Promise<void>;
  /** Every profile on this device, so the ones no saved route owns can be deleted. */
  readonly list: () => Promise<ReadonlyArray<string>>;
  /** A request through the profile. It never follows a redirect: a login is the person's to start. */
  readonly fetch: (
    profileId: string,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  readonly openWebSocket: (
    profileId: string,
    url: string,
    protocols?: string | Array<string>,
  ) => Socket.WebSocketLike;
}

/** None where the platform cannot pass a gateway, such as a browser tab. */
export class GatewayAccess extends Context.Reference<Option.Option<GatewayPlatform>>(
  "@t3tools/client-runtime/connection/gateway/GatewayAccess",
  { defaultValue: () => Option.none() },
) {}

// Requests are made all over a client and know only a URL, so which profile carries one is
// decided by its host. A gateway route is HTTPS and owns its host, so nothing else can match.
const profileIdsByHost = new Map<string, string>();
// Sign-ins under way. No saved route names their profile yet, and the sweep leaves them alone.
const provisionalProfileIds = new Set<string>();

export function pinGatewayProfile(httpBaseUrl: string, profileId: string): void {
  profileIdsByHost.set(new URL(httpBaseUrl).host, profileId);
}

function unpinGatewayProfile(profileId: string): void {
  for (const [host, pinned] of profileIdsByHost) {
    if (pinned === profileId) profileIdsByHost.delete(host);
  }
}

/** The profile that carries a request to `url`, if a gateway route owns its host. */
export function gatewayProfileIdFor(url: string | URL): string | undefined {
  if (profileIdsByHost.size === 0 || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === "https:" || parsed.protocol === "wss:"
    ? profileIdsByHost.get(parsed.host)
    : undefined;
}

/** `fetch` for a client runtime: a request to a gateway route's host rides that route's profile. */
export const gatewayFetch =
  (
    platform: GatewayPlatform | undefined,
    direct: typeof globalThis.fetch,
  ): typeof globalThis.fetch =>
  (input, init) => {
    const profileId =
      platform === undefined
        ? undefined
        : gatewayProfileIdFor(input instanceof Request ? input.url : input);
    return profileId === undefined || platform === undefined
      ? direct(input, init)
      : platform.fetch(profileId, input, init);
  };

/**
 * The socket constructor for a client runtime: a socket to a gateway route's host is opened
 * through that route's profile. Other sockets take only protocols, as a browser's do.
 */
export const gatewayWebSocketConstructor =
  (platform: GatewayPlatform | undefined): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
      throw new TypeError("WebSocket client options are not supported here.");
    }
    const profileId = platform === undefined ? undefined : gatewayProfileIdFor(url);
    return profileId === undefined || platform === undefined
      ? new globalThis.WebSocket(url, options)
      : platform.openWebSocket(profileId, url, options);
  };

/**
 * Sends an effect's requests through one profile, for the steps of a sign-in that no saved
 * route owns yet. The HTTP client reads its `fetch` from the fiber on every request.
 */
export const throughGatewayProfile = (platform: GatewayPlatform, profileId: string) =>
  Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
    platform.fetch(profileId, input, init),
  );

/**
 * The one HTTPS origin a person may sign in to. A scheme is optional and a port is allowed.
 * Anything else an address could carry, such as a path or a pairing code, is refused here: it
 * would travel to the gateway's login.
 */
export function normalizeGatewayOrigin(input: string): Option.Option<string> {
  const text = input.trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  if (text === "" || !URL.canParse(candidate)) return Option.none();
  const url = new URL(candidate);
  return url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
    ? Option.some(url.origin)
    : Option.none();
}

export type GatewayProbe =
  | { readonly _tag: "Environment"; readonly descriptor: ExecutionEnvironmentDescriptor }
  /** The gateway answered in the machine's place: a redirect, a login page, or a refusal. */
  | { readonly _tag: "SignInRequired" };

/**
 * Asks the address who it is, with no T3 credential. Only a decoded descriptor counts as the
 * machine answering. A network, DNS or certificate failure, or a busy server, fails instead.
 */
export const probeGateway = Effect.fn("clientRuntime.connection.gateway.probe")(function* (
  httpBaseUrl: string,
): Effect.fn.Return<
  GatewayProbe,
  ConnectionAttemptError,
  Effect.Services<ReturnType<typeof fetchRemoteEnvironmentDescriptor>>
> {
  return yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.map((descriptor) => ({ _tag: "Environment" as const, descriptor })),
    Effect.catch((error) =>
      error._tag === "RemoteEnvironmentAuthInvalidJsonError" ||
      (error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
        error.status < 500 &&
        error.status !== 429)
        ? Effect.succeed({ _tag: "SignInRequired" as const })
        : Effect.fail(mapRemoteEnvironmentError(error)),
    ),
  );
});

const platformError = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(msg("This device could not open your organization's sign-in.")),
    hop: "device",
  });

// What a platform throws is its own text, which may quote an address or more. The log names
// the step and nothing else; the platform's own log has the rest.
const platformFailure = (step: "begin" | "present" | "discard" | "list") =>
  Effect.logWarning("A gateway sign-in step failed on this platform.", { step });

const fromPlatform = <A>(step: "begin" | "present", run: () => Promise<A>) =>
  Effect.promise(run).pipe(
    Effect.catchDefect(() =>
      platformFailure(step).pipe(Effect.andThen(Effect.fail(platformError()))),
    ),
  );

// The platform knows a new profile before this side has its id, and a listing in that gap
// would show a profile nothing here vouches for yet. While any is opening, nothing is swept.
let profilesOpening = 0;

export const beginGatewayProfile = (platform: GatewayPlatform, origin: string) =>
  Effect.sync(() => void (profilesOpening += 1)).pipe(
    Effect.andThen(fromPlatform("begin", () => platform.begin(origin))),
    Effect.tap((profileId) => Effect.sync(() => provisionalProfileIds.add(profileId))),
    Effect.ensuring(Effect.sync(() => void (profilesOpening -= 1))),
  );

export const presentGatewaySignIn = (
  platform: GatewayPlatform,
  profileId: string,
  returnUrl: string,
) => fromPlatform("present", () => platform.present(profileId, returnUrl));

/** The profile now belongs to a saved route, which the sweep reads from the registry. */
export const commitGatewayProfile = (httpBaseUrl: string, profileId: string) =>
  Effect.sync(() => {
    pinGatewayProfile(httpBaseUrl, profileId);
    provisionalProfileIds.delete(profileId);
  });

/** Whether the platform deleted the profile. A failure is logged; a caller may try again. */
export const discardGatewayProfile = (platform: GatewayPlatform, profileId: string) =>
  Effect.sync(() => {
    provisionalProfileIds.delete(profileId);
    unpinGatewayProfile(profileId);
  }).pipe(
    Effect.andThen(Effect.promise(() => platform.discard(profileId))),
    Effect.as(true),
    Effect.catchDefect(() => Effect.as(platformFailure("discard"), false)),
  );

/**
 * Deletes every profile no saved route owns: at startup, what an interrupted sign-in left
 * behind, and afterwards the profile of each route that is removed or replaced. Runs until
 * interrupted.
 */
export const sweepGatewayProfiles = Effect.fn("clientRuntime.connection.gateway.sweep")(function* (
  saved: SubscriptionRef.SubscriptionRef<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>,
) {
  const platform = Option.getOrUndefined(yield* GatewayAccess);
  if (platform === undefined) return;
  const ownedBy = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
    [...entries.values()]
      .flatMap(connectionRoutes)
      .flatMap((route) => {
        const profile = Option.getOrUndefined(route.profile);
        return profile?._tag === "BearerConnectionProfile" && profile.gateway !== undefined
          ? [profile.gateway.profileId]
          : [];
      })
      .sort();
  yield* SubscriptionRef.changes(saved).pipe(
    Stream.map(ownedBy),
    Stream.changesWith((a, b) => a.join("\n") === b.join("\n")),
    Stream.runForEach(() =>
      Effect.promise(() => platform.list()).pipe(
        // Ownership is read after the listing returns, never before: a sign-in completed while
        // it was out is saved before it stops being provisional, so it is one or the other here.
        Effect.zip(SubscriptionRef.get(saved)),
        Effect.flatMap(([profileIds, entries]) => {
          if (profilesOpening > 0) return Effect.void;
          const owned = new Set(ownedBy(entries));
          return Effect.forEach(
            profileIds.filter(
              (profileId) => !owned.has(profileId) && !provisionalProfileIds.has(profileId),
            ),
            (profileId) => discardGatewayProfile(platform, profileId),
            { discard: true },
          );
        }),
        Effect.catchDefect(() => platformFailure("list")),
      ),
    ),
  );
});
