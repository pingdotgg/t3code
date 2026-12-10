import type { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";
import type { EnvironmentConnectionPresentation } from "./presentation.ts";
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
  /**
   * The address that loads `url` through the profile for what takes only an address: an image
   * or media element, a download, an upload that reports progress. Absent where the platform's
   * own loaders already use the profile.
   */
  readonly nativeUrl?: (profileId: string, url: string) => string;
}

/** None where the platform cannot pass a gateway, such as a browser tab. */
export class GatewayAccess extends Context.Reference<Option.Option<GatewayPlatform>>(
  "@t3tools/client-runtime/connection/gateway/GatewayAccess",
  { defaultValue: () => Option.none() },
) {}

// Requests are made all over a client and know only a URL, so which profile carries one is
// decided by its host. A gateway route is HTTPS and owns its host, so nothing else can match.
const pinsByHost = new Map<
  string,
  { readonly profileId: string; readonly platform: GatewayPlatform }
>();
// Sign-ins under way. No saved route names their profile yet, and the sweep leaves them alone.
const provisionalProfileIds = new Set<string>();

export function pinGatewayProfile(
  platform: GatewayPlatform,
  httpBaseUrl: string,
  profileId: string,
): void {
  pinsByHost.set(new URL(httpBaseUrl).host, { profileId, platform });
}

function unpinGatewayProfile(profileId: string): void {
  for (const [host, pinned] of pinsByHost) {
    if (pinned.profileId === profileId) pinsByHost.delete(host);
  }
}

function gatewayPinFor(url: string | URL) {
  if (pinsByHost.size === 0 || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === "https:" || parsed.protocol === "wss:"
    ? pinsByHost.get(parsed.host)
    : undefined;
}

/** The profile that carries a request to `url`, if a gateway route owns its host. */
export function gatewayProfileIdFor(url: string | URL): string | undefined {
  return gatewayPinFor(url)?.profileId;
}

/** Where an image, media element, download or upload loads `url` from. See `nativeUrl`. */
export function gatewayNativeUrl(url: string): string {
  const pin = gatewayPinFor(url);
  return pin?.platform.nativeUrl?.(pin.profileId, url) ?? url;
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

/** Every route of a saved environment that passes a company gateway, in route order. */
export function gatewayRoutes(entry: ConnectionCatalogEntry) {
  return connectionRoutes(entry).flatMap((route) => {
    const profile = Option.getOrUndefined(route.profile);
    return profile?._tag === "BearerConnectionProfile" && profile.gateway !== undefined
      ? [{ profile, gateway: profile.gateway }]
      : [];
  });
}

/** The first route of a saved environment that passes a company gateway, if it has one. */
export function gatewayRoute(entry: ConnectionCatalogEntry) {
  return gatewayRoutes(entry)[0];
}

/**
 * What only the person can do to get a gateway route working again. `resume` signs in on the
 * saved route and keeps it. `setup` takes them through adding the address again, which stages
 * a new sign-in beside the old one and replaces the route once it works.
 */
export interface GatewayRecovery {
  readonly action: "sign-in-again" | "switch-account" | "pair-again" | "sign-in";
  readonly through: "resume" | "setup";
  readonly httpBaseUrl: string;
}

export function gatewayRecovery(
  entry: ConnectionCatalogEntry,
  connection: Pick<EnvironmentConnectionPresentation, "phase" | "failureCause">,
): GatewayRecovery | null {
  const route = gatewayRoute(entry);
  if (route === undefined) return null;
  // Connected over another of its routes, the environment needs nothing from the person.
  if (connection.phase === "connected") return null;
  const { httpBaseUrl } = route.profile;
  if (route.gateway.signedOut === true) return { action: "sign-in", through: "setup", httpBaseUrl };
  if (!entry.enabled) return null;
  const paired = route.gateway.grant === "pairing";
  switch (connection.failureCause) {
    case "gateway_sign_in_required":
      return { action: "sign-in-again", through: "resume", httpBaseUrl };
    // A paired route cannot turn into a signed-in one in place: its T3 session is replaced.
    case "proxy_sign_in_required":
      return { action: "sign-in-again", through: paired ? "setup" : "resume", httpBaseUrl };
    case "proxy_required":
      return { action: "sign-in-again", through: "setup", httpBaseUrl };
    case "proxy_access_denied":
      return { action: "switch-account", through: "setup", httpBaseUrl };
    case "session_expired":
    case "session_revoked":
      return paired
        ? { action: "pair-again", through: "setup", httpBaseUrl }
        : { action: "sign-in-again", through: "resume", httpBaseUrl };
    default:
      return null;
  }
}

/** `status` stands where a row says Connected, `notice` in a chat, `button` on the control. */
export function gatewayRecoveryText(
  recovery: GatewayRecovery,
  resolve: M = mFallback,
): { readonly status: string | null; readonly notice: string; readonly button: string } {
  switch (recovery.action) {
    case "sign-in-again":
      return {
        status: null,
        notice: resolve(msg("Your company sign-in ended.")),
        button: resolve(msg("Sign in again")),
      };
    case "switch-account":
      return {
        status: resolve(msg("Access denied")),
        notice: resolve(msg("Access denied for this account.")),
        button: resolve(msg("Switch account")),
      };
    case "pair-again":
      return {
        status: null,
        notice: resolve(msg("This device's pairing ended.")),
        button: resolve(msg("Pair again")),
      };
    case "sign-in":
      return {
        status: resolve(msg("Signed out")),
        notice: resolve(msg("You signed out of this environment.")),
        button: resolve(msg({ context: "button, start a company sign-in" })`Sign in`),
      };
  }
}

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
// Set by a sweep that held back. It runs again once the last opening has settled.
let sweepAgain: (() => void) | undefined;

export const beginGatewayProfile = (platform: GatewayPlatform, origin: string) =>
  Effect.sync(() => void (profilesOpening += 1)).pipe(
    Effect.andThen(fromPlatform("begin", () => platform.begin(origin))),
    Effect.tap((profileId) => Effect.sync(() => provisionalProfileIds.add(profileId))),
    Effect.ensuring(
      Effect.sync(() => {
        profilesOpening -= 1;
        if (profilesOpening > 0) return;
        sweepAgain?.();
        sweepAgain = undefined;
      }),
    ),
  );

export const presentGatewaySignIn = (
  platform: GatewayPlatform,
  profileId: string,
  returnUrl: string,
) => fromPlatform("present", () => platform.present(profileId, returnUrl));

/** The profile now belongs to a saved route, which the sweep reads from the registry. */
export const commitGatewayProfile = (
  platform: GatewayPlatform,
  httpBaseUrl: string,
  profileId: string,
) =>
  Effect.sync(() => {
    pinGatewayProfile(platform, httpBaseUrl, profileId);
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
        // A signed-out route keeps its address, not its sign-in: that profile is swept too.
        return profile?._tag === "BearerConnectionProfile" &&
          profile.gateway !== undefined &&
          profile.gateway.signedOut !== true
          ? [profile.gateway.profileId]
          : [];
      })
      .sort();
  const held = yield* Queue.sliding<void>(1);
  yield* SubscriptionRef.changes(saved).pipe(
    Stream.map(ownedBy),
    Stream.changesWith((a, b) => a.join("\n") === b.join("\n")),
    Stream.merge(Stream.fromQueue(held)),
    Stream.runForEach(() =>
      Effect.promise(() => platform.list()).pipe(
        // Ownership is read after the listing returns, never before: a sign-in completed while
        // it was out is saved before it stops being provisional, so it is one or the other here.
        Effect.zip(SubscriptionRef.get(saved)),
        Effect.flatMap(([profileIds, entries]) => {
          if (profilesOpening > 0) {
            sweepAgain = () => Queue.offerUnsafe(held, undefined);
            return Effect.void;
          }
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
