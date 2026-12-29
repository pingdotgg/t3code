/**
 * The web half of the extension slot. An extension's `web` module exports `registerWebExtension`,
 * which the app runs once at startup. Components it registers read data through the hooks below,
 * which the app implements over its own RPC connection; they never reach the server directly.
 */
import { createContext, useContext, useSyncExternalStore, type ComponentType } from "react";
import type * as Rpc from "effect/rpc/Rpc";

/** A key into the extension's own translation catalogs. */
export type ExtensionMessageKey = string;

/**
 * Looks `key` up in the current locale's catalog, then English, then returns the key itself.
 * `{name}` placeholders take `values[name]`; there are no plural forms (pick keys yourself).
 */
export type ExtensionTranslate = (
  key: ExtensionMessageKey,
  values?: Readonly<Record<string, string | number>>,
) => string;

export type ExtensionIcon = ComponentType<{ readonly className?: string }>;

export interface ExtensionRouteProps {
  /** `$name` segments of the route's path, decoded. */
  readonly params: Readonly<Record<string, string>>;
  /** Where the route is shown: the main area, or a split pane next to other work. */
  readonly placement: "page" | "pane";
}

export interface ExtensionRoute {
  /**
   * The path under `/x/<id>/`: `""` is the mode's home, `"items/$itemId"` takes a parameter.
   * Static segments win over parameters; the first match in list order wins between equals.
   */
  readonly path: string;
  readonly component: ComponentType<ExtensionRouteProps>;
  /** Whether "open in a pane" offers this route. */
  readonly pane?: boolean;
  /** The label a pane showing this route carries. Defaults to the mode's label. */
  readonly title?: (params: Readonly<Record<string, string>>) => string;
}

/** The extension's one sidebar mode, shown after the built-in ones in the mode switcher. */
export interface ExtensionMode {
  readonly label: ExtensionMessageKey;
  readonly icon: ExtensionIcon;
  readonly routes: ReadonlyArray<ExtensionRoute>;
  /** The sidebar body while the mode is active. Without one the sidebar shows the mode's label. */
  readonly sidebar?: ComponentType;
}

/** What a command can do when it runs. Paths are app paths, such as `/x/<id>/items/42`. */
export interface ExtensionNavigation {
  readonly navigate: (path: string) => void;
  readonly openInPane: (path: string) => void;
  /** Opens the app's own account sign-in, the one that binds this server's signed HTTP client. */
  readonly openSignIn: () => void;
}

export interface ExtensionCommand {
  /** Unique within the extension. */
  readonly id: string;
  readonly label: ExtensionMessageKey;
  /** Extra words the command palette matches. */
  readonly keywords?: ReadonlyArray<string>;
  readonly icon?: ExtensionIcon;
  readonly run: (navigation: ExtensionNavigation) => void;
}

/** App pages whose permission belongs to the extension's service as well as to the app's own. */
export type ExtensionHostPage = "bots.approvals" | "bots.fleet";

/** What the signed-in person may open, by the extension's own permission check. */
export interface ExtensionVisibility {
  /**
   * False hides the mode: the person may open none of its pages. True while that isn't known yet,
   * so the mode can show its own sign-in.
   */
  readonly mode: boolean;
  /** Whether the command palette offers this command. */
  readonly command: (id: string) => boolean;
  /** The service's answer for an app page; null when it has none, which leaves the app's rule. */
  readonly hostPage: (page: ExtensionHostPage) => boolean | null;
}

/** A section on the extension's Settings page. */
export interface ExtensionSettingsSection {
  readonly id: string;
  readonly label: ExtensionMessageKey;
  readonly component: ComponentType;
}

export type ExtensionCatalog = Readonly<Record<ExtensionMessageKey, string>>;

export interface WebExtensionContext {
  readonly extensionId: string;
  /** Sets the extension's sidebar mode. A second call replaces the first. */
  readonly setMode: (mode: ExtensionMode) => void;
  readonly addCommand: (command: ExtensionCommand) => void;
  readonly addSettingsSection: (section: ExtensionSettingsSection) => void;
  /**
   * Hides the mode and commands from people who may not use them. `visibility` returns the same
   * store for the same host. Without it, everyone sees everything. Routes must still check for
   * themselves: a link can open any of them.
   */
  readonly setVisibility: (
    visibility: (host: ExtensionHost) => ExtensionStore<ExtensionVisibility>,
  ) => void;
  /**
   * A catalog for one of the app's locales (`en`, `de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`,
   * `ru`, `sv`, `zh`). English is required: it is the fallback for every other locale.
   */
  readonly addTranslations: (locale: string, catalog: ExtensionCatalog) => void;
}

/** What an extension's `web` module exports. Runs once, synchronously, before the app renders. */
export type RegisterWebExtension = (ctx: WebExtensionContext) => void;

export const defineWebExtension = (register: RegisterWebExtension): RegisterWebExtension =>
  register;

/** The app could not run the call: no environment, not connected, or not allowed. */
export interface ExtensionUnavailable {
  readonly _tag: "ExtensionUnavailable";
  readonly message: string;
}

export interface ExtensionQueryState<A, E> {
  /** The last value, kept while a refresh runs or after a later failure. */
  readonly value: A | undefined;
  readonly error: E | ExtensionUnavailable | undefined;
  /** A request is in flight. */
  readonly waiting: boolean;
  readonly refresh: () => void;
}

export interface ExtensionQueryOptions {
  /** A value younger than this is served without a request. Defaults to 30 seconds. */
  readonly staleTimeMs?: number;
  /** Re-runs the query on this interval while something reads it. */
  readonly refreshIntervalMs?: number;
}

export type ExtensionCommandResult<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E | ExtensionUnavailable };

export interface ExtensionCommandState<P, A, E> {
  readonly run: (payload: P) => Promise<ExtensionCommandResult<A, E>>;
  readonly running: boolean;
  /** False when this client lacks the RPC's access; hide or disable the action. */
  readonly allowed: boolean;
}

export interface ExtensionSubscriptionState<A, E> {
  /** The latest streamed value. */
  readonly value: A | undefined;
  readonly error: E | ExtensionUnavailable | undefined;
}

/** An external store the hooks read with `useSyncExternalStore`. `get` returns a stable value. */
export interface ExtensionStore<S> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: () => S;
}

export interface ExtensionCommandStore<P, A, E> extends ExtensionStore<{
  readonly running: boolean;
  readonly allowed: boolean;
}> {
  readonly run: (payload: P) => Promise<ExtensionCommandResult<A, E>>;
}

/**
 * The app's side of the hooks. Extensions use the hooks below, not this object. Each method
 * returns the same store for the same RPC and payload, so the hooks subscribe once.
 */
export interface ExtensionHost {
  /** The environment the extension's RPCs go to: the primary one. Null while there is none. */
  readonly environmentId: string | null;
  /** The app's current locale code (`en`, `pt-BR`, …), for `Intl` formatting and plural rules. */
  readonly locale: string;
  readonly t: ExtensionTranslate;
  readonly navigation: ExtensionNavigation;
  readonly query: <R extends Rpc.Any>(
    rpc: R,
    payload: Rpc.Payload<R>,
    options?: ExtensionQueryOptions,
  ) => ExtensionStore<ExtensionQueryState<Rpc.Success<R>, Rpc.Error<R>>>;
  readonly command: <R extends Rpc.Any>(
    rpc: R,
  ) => ExtensionCommandStore<Rpc.Payload<R>, Rpc.Success<R>, Rpc.Error<R>>;
  readonly subscription: <R extends Rpc.Any>(
    rpc: R,
    payload: Rpc.Payload<R>,
  ) => ExtensionStore<ExtensionSubscriptionState<Rpc.SuccessChunk<R>, Rpc.ErrorExit<R>>>;
}

export const ExtensionHostContext = createContext<ExtensionHost | null>(null);

export function useExtensionHost(): ExtensionHost {
  const host = useContext(ExtensionHostContext);
  if (host === null) {
    throw new Error("Extension components render inside the app's extension host.");
  }
  return host;
}

export function useExtensionTranslation(): ExtensionTranslate {
  return useExtensionHost().t;
}

export function useExtensionLocale(): string {
  return useExtensionHost().locale;
}

export function useExtensionNavigation(): ExtensionNavigation {
  return useExtensionHost().navigation;
}

/** Calls a unary RPC and keeps its answer, shared by every reader of the same payload. */
export function useExtensionQuery<R extends Rpc.Any>(
  rpc: R,
  payload: Rpc.Payload<R>,
  options?: ExtensionQueryOptions,
): ExtensionQueryState<Rpc.Success<R>, Rpc.Error<R>> {
  const store = useExtensionHost().query(rpc, payload, options);
  return useSyncExternalStore(store.subscribe, store.get);
}

/** A unary RPC that changes something. Refresh affected queries after it succeeds. */
export function useExtensionCommand<R extends Rpc.Any>(
  rpc: R,
): ExtensionCommandState<Rpc.Payload<R>, Rpc.Success<R>, Rpc.Error<R>> {
  const store = useExtensionHost().command(rpc);
  const state = useSyncExternalStore(store.subscribe, store.get);
  return { run: store.run, running: state.running, allowed: state.allowed };
}

/** Follows a stream RPC while the component is mounted. */
export function useExtensionSubscription<R extends Rpc.Any>(
  rpc: R,
  payload: Rpc.Payload<R>,
): ExtensionSubscriptionState<Rpc.SuccessChunk<R>, Rpc.ErrorExit<R>> {
  const store = useExtensionHost().subscription(rpc, payload);
  return useSyncExternalStore(store.subscribe, store.get);
}
