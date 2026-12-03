import type { Clerk } from "@clerk/clerk-js";
import type { CustomPage, UserButtonProps } from "@clerk/shared/types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { clerkAppearance } from "../cloud/clerkAppearance.ts";
import {
  hasCloudPublicConfig,
  relayTokenOptions,
  resolveCloudPublicConfig,
  type CloudPublicConfig,
} from "../cloud/publicConfig.ts";

// T3 Connect's Clerk session, as apps/web's ClerkProvider + ManagedRelayAuthProvider give it.
// clerk-js and Clerk's UI script load on first use, so a build or page without T3 Connect never
// downloads them.

export const CloudAccount = Schema.Struct({
  accountId: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
});
export type CloudAccount = typeof CloudAccount.Type;

export const CloudAuthStatus = Schema.Literals([
  /** This build has no T3 Connect configuration. */
  "disabled",
  "loading",
  /** Clerk failed to load; only a page reload retries it. */
  "failed",
  "signed-out",
  "signed-in",
]);

export const CloudAuthState = Schema.Struct({
  status: CloudAuthStatus,
  account: Schema.NullOr(CloudAccount),
});
export type CloudAuthState = typeof CloudAuthState.Type;

export class CloudAuthLoadError extends Schema.TaggedError<CloudAuthLoadError>()(
  "CloudAuthLoadError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not load T3 Connect sign-in.";
  }
}

export class CloudAuthTokenError extends Schema.TaggedError<CloudAuthTokenError>()(
  "CloudAuthTokenError",
  {
    reason: Schema.Literals(["disabled", "signed-out", "unavailable", "timeout"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "T3 Connect is not configured.";
      case "signed-out":
        return "Sign in to T3 Connect first.";
      case "timeout":
        return "Timed out obtaining the T3 Connect session token.";
      case "unavailable":
        return "The T3 Connect session token is unavailable.";
    }
  }
}

export class CloudAuth extends Context.Service<
  CloudAuth,
  {
    readonly enabled: boolean;
    /** The session: the latest value on subscribe, then each change. Subscribing loads Clerk. */
    readonly state: Stream.Stream<CloudAuthState>;
    readonly accountId: Effect.Effect<Option.Option<string>>;
    /** apps/web's useT3ConnectAuthPrompt: Clerk's sign-in modal, or a reload when Clerk failed. */
    readonly openSignIn: Effect.Effect<void>;
    /** `openSignIn` that lands on `redirectUrl` after signing in or up, such as /connect's authorize URL. */
    readonly openSignInTo: (redirectUrl: string) => Effect.Effect<void>;
    readonly signOut: Effect.Effect<void>;
    readonly openUserProfile: (input: {
      readonly startPath: string;
      readonly customPages: ReadonlyArray<CustomPage>;
    }) => Effect.Effect<void>;
    /** Mounts Clerk's user button into `element` until the scope closes. */
    readonly mountUserButton: (
      element: HTMLDivElement,
      props: UserButtonProps,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** A Clerk session token for the relay's JWT template. */
    readonly relayToken: Effect.Effect<string, CloudAuthTokenError>;
  }
>()("@t3tools/web-effect/services/CloudAuth") {}

declare global {
  interface Window {
    __internal_ClerkUICtor?: NonNullable<
      NonNullable<Parameters<Clerk["load"]>[0]>["ui"]
    >["ClerkUI"];
    __clerk_internal_electron?: ClerkElectronBridge;
  }
}

const DISABLED: CloudAuthState = { status: "disabled", account: null };
const LOADING: CloudAuthState = { status: "loading", account: null };

function stateOf(clerk: Clerk): CloudAuthState {
  const user = clerk.user;
  if (!user) return { status: "signed-out", account: null };
  return {
    status: "signed-in",
    account: {
      accountId: user.id,
      name: user.fullName ?? null,
      email: user.primaryEmailAddress?.emailAddress ?? null,
      imageUrl: user.imageUrl || null,
    },
  };
}

// Clerk retries a failed token request itself but waits seconds first; a fresh request usually
// answers at once, so a slow read is replaced (client-runtime's managed relay session does too).
const TOKEN_READ_TIMEOUT = "4 seconds";
const TOKEN_READ_ATTEMPTS = 3;

/**
 * Settings and other sheets sit in the browser's top layer (popovers), above any z-index, so a
 * Clerk modal or menu opened from them would draw underneath. Each one's portal is promoted to a
 * manual popover of its own, which puts it on top of the top layer stack.
 */
function promoteClerkModals(): void {
  // An open modal sheet marks the rest of the page inert, which would leave Clerk's UI visible
  // but unclickable. The kit leaves alone what it treats as its DevTools layer, so Clerk's roots
  // take that mark; the inert they already got is cleared.
  const release = (element: Element) => {
    if (!(element instanceof HTMLElement)) return;
    if (!element.hasAttribute("data-effect-ui-devtools")) {
      element.setAttribute("data-effect-ui-devtools", "");
    }
    if (element.inert) element.inert = false;
    if (element.hasAttribute("aria-hidden")) element.removeAttribute("aria-hidden");
  };
  const promote = () => {
    const clerkRoot = document.getElementById("clerk-components");
    if (clerkRoot) release(clerkRoot);
    for (const portal of document.querySelectorAll("body > [popover][data-clerk-portal]")) {
      release(portal);
    }
    for (const layer of document.querySelectorAll<HTMLElement>(
      ".cl-modalBackdrop, .cl-userButtonPopoverCard",
    )) {
      let portal: HTMLElement = layer;
      while (portal.parentElement && portal.parentElement !== document.body) {
        portal = portal.parentElement;
      }
      if (portal.parentElement !== document.body || portal.matches(":popover-open")) continue;
      portal.setAttribute("data-clerk-portal", "");
      release(portal);
      const modal = layer.matches(".cl-modalBackdrop");
      portal.setAttribute("popover", "manual");
      Object.assign(portal.style, {
        position: "fixed",
        inset: "0",
        margin: "0",
        padding: "0",
        border: "0",
        background: "transparent",
        width: "100%",
        height: "100%",
        maxWidth: "none",
        maxHeight: "none",
        overflow: "visible",
        // A menu's portal covers the page but only its card takes clicks; outside clicks still
        // reach the page, where Clerk dismisses the menu.
        pointerEvents: modal ? "auto" : "none",
      });
      if (!modal) layer.style.pointerEvents = "auto";
      portal.showPopover();
    }
  };
  new MutationObserver(promote).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["inert", "aria-hidden"],
  });
}

/** What `@clerk/electron/preload`'s `exposeClerkBridge` publishes in the desktop app. */
interface ClerkElectronBridge {
  readonly tokenCache: {
    readonly getToken: (key: string) => Promise<string | null | undefined>;
    readonly saveToken: (key: string, value: string) => Promise<void>;
  };
  readonly oauthTransport: {
    readonly getRedirectUrl: () => Promise<string>;
    readonly open: (url: string) => Promise<{ readonly callbackUrl: string }>;
  };
}

// @clerk/electron's react ClerkProvider, over the CDN ClerkJS: its version and client JWT key.
const CLERK_ELECTRON_SDK_VERSION = "0.1.20";
const CLERK_CLIENT_JWT_KEY = "__clerk_client_jwt";

/**
 * What `@clerk/electron/react` changes for the desktop renderer, which has no cookies on its
 * custom scheme: the client JWT travels as a bearer token kept in the main process, OAuth opens
 * in the system browser, passkeys go through the native bridge, and Clerk never navigates the
 * window for its own virtual routes.
 */
async function prepareElectronClerk(clerk: Clerk, bridge: ClerkElectronBridge) {
  const [{ createPasskeyProvider }, { isVirtualRouterPath }, { ALLOWED_PROTOCOLS }] =
    await Promise.all([
      import("@clerk/electron/passkeys"),
      import("@clerk/shared/internal/clerk-js/url"),
      import("@clerk/shared/internal/clerk-js/windowNavigate"),
    ]);
  createPasskeyProvider(clerk);
  clerk.__internal_onBeforeRequest(async (request) => {
    request.credentials = "omit";
    request.url?.searchParams.append("_is_native", "1");
    request.url?.searchParams.append("_electron_sdk_version", CLERK_ELECTRON_SDK_VERSION);
    const token = await bridge.tokenCache.getToken(CLERK_CLIENT_JWT_KEY);
    if (token) {
      const headers = new Headers(request.headers);
      headers.set("Authorization", `Bearer ${token}`);
      request.headers = headers;
    }
  });
  clerk.__internal_onAfterResponse(async (_request, response) => {
    const authorization = response?.headers.get("Authorization");
    if (!authorization) return;
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : authorization;
    await bridge.tokenCache.saveToken(CLERK_CLIENT_JWT_KEY, token);
  });
  const navigate = clerkNavigate(isVirtualRouterPath);
  const protocol = window.location.protocol;
  return {
    standardBrowser: false,
    routerPush: navigate,
    routerReplace: navigate,
    __internal_oauthTransport: {
      getRedirectUrl: () => bridge.oauthTransport.getRedirectUrl(),
      // Clerk finishes the OAuth flow with the callback URL the system browser returned.
      open: (url: URL) => bridge.oauthTransport.open(url.href),
    },
    ...(ALLOWED_PROTOCOLS.includes(protocol) || protocol === "file:"
      ? {}
      : { allowedRedirectProtocols: [protocol] }),
  } as const;
}

/**
 * Clerk's router hooks. Its redirect after signing in names the page already showing; letting it
 * set the location there reloads the whole app (apps/web only changes its hash), losing state such
 * as the setup wizard that a fresh sign-in opens.
 */
const clerkNavigate =
  (isVirtualRouterPath: (to: string) => boolean) =>
  (to: string, metadata?: { readonly windowNavigate: (to: URL | string) => void }) => {
    if (isVirtualRouterPath(to)) return;
    if (new URL(to, window.location.href).href === window.location.href) return;
    if (metadata !== undefined) metadata.windowNavigate(to);
    else window.location.assign(to);
  };

/**
 * apps/web's resolveClerkSignInProps: a desktop window that routes through the hash resets any
 * Clerk virtual pathname, keeping the T3 page in the hash.
 */
function signInRedirectUrl(href: string): string {
  if (window.__clerk_internal_electron === undefined) return href;
  const url = new URL(href);
  if (!url.hash.startsWith("#/")) return href;
  url.pathname = "/";
  url.search = "";
  return url.toString();
}

const importClerk = (config: CloudPublicConfig) =>
  Effect.tryPromise({
    try: async () => {
      // As @clerk/react does: ClerkJS and its UI come from Clerk's CDN, split into small chunks,
      // instead of bundling all of @clerk/clerk-js into the app. Both load from the Frontend API
      // host, which the desktop's content security policy allows.
      const { loadClerkJSScript, loadClerkUIScript } =
        await import("@clerk/shared/loadClerkJsScript");
      const publishableKey = config.clerkPublishableKey;
      await Promise.all([
        loadClerkJSScript({ publishableKey }),
        loadClerkUIScript({ publishableKey }),
      ]);
      const clerk = (globalThis as { Clerk?: Clerk }).Clerk;
      if (clerk === undefined) throw new Error("ClerkJS did not load.");
      const options = {
        appearance: clerkAppearance,
        ...(window.__internal_ClerkUICtor
          ? { ui: { ClerkUI: window.__internal_ClerkUICtor } }
          : {}),
      };
      const electron = window.__clerk_internal_electron;
      const { isVirtualRouterPath } = await import("@clerk/shared/internal/clerk-js/url");
      const navigate = clerkNavigate(isVirtualRouterPath);
      await clerk.load(
        electron === undefined
          ? { ...options, routerPush: navigate, routerReplace: navigate }
          : { ...options, ...(await prepareElectronClerk(clerk, electron)) },
      );
      promoteClerkModals();
      return clerk;
    },
    catch: (cause) => new CloudAuthLoadError({ cause }),
  });

/** Each Clerk resource change, until the scope closes and the listener is removed. */
const clerkChanges = (clerk: Clerk) =>
  Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => clerk.addListener(() => Queue.offerUnsafe(queue, undefined))),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );

const make = Effect.gen(function* () {
  const config = hasCloudPublicConfig() ? resolveCloudPublicConfig() : null;
  const state = yield* SubscriptionRef.make(config === null ? DISABLED : LOADING);
  const scope = yield* Effect.scope;

  const loaded: Effect.Effect<Clerk, CloudAuthLoadError> =
    config === null
      ? Effect.fail(new CloudAuthLoadError({}))
      : yield* Effect.cached(
          importClerk(config).pipe(
            Effect.tap((clerk) =>
              SubscriptionRef.set(state, stateOf(clerk)).pipe(
                Effect.andThen(
                  Effect.forkIn(
                    clerkChanges(clerk).pipe(
                      Stream.runForEach(() => SubscriptionRef.set(state, stateOf(clerk))),
                    ),
                    scope,
                  ),
                ),
              ),
            ),
            Effect.tapError((error) =>
              Effect.logWarning("Could not load T3 Connect sign-in.", { error }).pipe(
                Effect.andThen(SubscriptionRef.set(state, { status: "failed", account: null })),
              ),
            ),
            Effect.withSpan("CloudAuth.load"),
          ),
        );

  const startLoading = config === null ? Effect.void : Effect.forkIn(Effect.ignore(loaded), scope);

  const whenLoaded = (use: (clerk: Clerk) => void) =>
    loaded.pipe(
      Effect.flatMap((clerk) => Effect.sync(() => use(clerk))),
      Effect.catchTags({
        // Clerk caches its failed script load for the life of the page and never retries.
        CloudAuthLoadError: () => Effect.sync(() => window.location.reload()),
      }),
    );

  const relayToken: Effect.Effect<string, CloudAuthTokenError> =
    config === null
      ? Effect.fail(new CloudAuthTokenError({ reason: "disabled" }))
      : loaded.pipe(
          Effect.mapError((cause) => new CloudAuthTokenError({ reason: "unavailable", cause })),
          Effect.flatMap((clerk) => {
            const session = clerk.session;
            if (!session) return Effect.fail(new CloudAuthTokenError({ reason: "signed-out" }));
            return Effect.tryPromise({
              try: () => session.getToken(relayTokenOptions(config)),
              catch: (cause) => new CloudAuthTokenError({ reason: "unavailable", cause }),
            }).pipe(
              Effect.timeoutOption(TOKEN_READ_TIMEOUT),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new CloudAuthTokenError({ reason: "timeout" })),
                  onSome: (token) =>
                    token
                      ? Effect.succeed(token)
                      : Effect.fail(new CloudAuthTokenError({ reason: "unavailable" })),
                }),
              ),
              Effect.retry({
                times: TOKEN_READ_ATTEMPTS - 1,
                while: (error) => error.reason === "timeout",
              }),
            );
          }),
          Effect.withSpan("CloudAuth.relayToken"),
        );

  // Set sign-up's redirect too; switching from sign-in otherwise falls back to the modal's
  // opening URL (apps/web's resolveClerkSignInProps).
  const openSignInTo = (redirectUrl: string | undefined) =>
    whenLoaded((clerk) => {
      const href = signInRedirectUrl(redirectUrl ?? window.location.href);
      clerk.openSignIn({ forceRedirectUrl: href, signUpForceRedirectUrl: href });
    });

  return CloudAuth.of({
    enabled: config !== null,
    state: Stream.unwrap(Effect.as(startLoading, SubscriptionRef.changes(state))),
    accountId: SubscriptionRef.get(state).pipe(
      Effect.map((current) => Option.fromNullishOr(current.account?.accountId)),
    ),
    openSignIn: openSignInTo(undefined).pipe(Effect.withSpan("CloudAuth.openSignIn")),
    openSignInTo: Effect.fn("CloudAuth.openSignInTo")(function* (redirectUrl) {
      yield* openSignInTo(redirectUrl);
    }),
    signOut: loaded.pipe(
      Effect.flatMap((clerk) => Effect.promise(() => clerk.signOut())),
      Effect.ignore,
      Effect.withSpan("CloudAuth.signOut"),
    ),
    openUserProfile: Effect.fn("CloudAuth.openUserProfile")(function* (input) {
      yield* whenLoaded((clerk) =>
        clerk.openUserProfile({
          __experimental_startPath: input.startPath,
          customPages: [...input.customPages],
        }),
      );
    }),
    mountUserButton: Effect.fn("CloudAuth.mountUserButton")(function* (element, props) {
      yield* Effect.acquireRelease(
        loaded.pipe(
          Effect.tap((clerk) => Effect.sync(() => clerk.mountUserButton(element, props))),
          Effect.option,
        ),
        (clerk) =>
          Effect.sync(() => {
            if (Option.isSome(clerk)) clerk.value.unmountUserButton(element);
          }),
      );
    }),
    relayToken,
  });
});

export const layer = Layer.effect(CloudAuth, make);

/** Tests and builds without T3 Connect: always disabled. */
export const layerDisabled = Layer.succeed(
  CloudAuth,
  CloudAuth.of({
    enabled: false,
    state: Stream.concat(Stream.succeed(DISABLED), Stream.never),
    accountId: Effect.succeedNone,
    openSignIn: Effect.void,
    openSignInTo: Effect.fn("CloudAuth.openSignInTo")(function* () {}),
    signOut: Effect.void,
    openUserProfile: Effect.fn("CloudAuth.openUserProfile")(function* () {}),
    mountUserButton: Effect.fn("CloudAuth.mountUserButton")(function* () {}),
    relayToken: Effect.fail(new CloudAuthTokenError({ reason: "disabled" })),
  }),
);
