import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// The part of the WebExtension API the worker uses, as Chromium, Firefox and Safari share it.
// Members a browser may lack are optional: `debugger` is Chromium's, and Safari has neither
// `declarativeNetRequest` session rules nor `webRequest`.

export interface BrowserEvent<Args extends ReadonlyArray<unknown>> {
  addListener(listener: (...args: Args) => void): void;
  removeListener(listener: (...args: Args) => void): void;
}

export interface BrowserTab {
  readonly id?: number;
  readonly windowId: number;
  readonly url?: string;
  readonly title?: string;
  readonly favIconUrl?: string;
  readonly status?: string;
  readonly active: boolean;
}

export interface DebuggerTarget {
  readonly tabId?: number;
}

export interface NetRequestRule {
  readonly id: number;
  readonly priority: number;
  readonly action: { readonly type: "block" };
  readonly condition: {
    readonly tabIds?: ReadonlyArray<number>;
    readonly regexFilter?: string;
    readonly resourceTypes?: ReadonlyArray<string>;
  };
}

/** A response as `webRequest` reports it once its headers are in. */
export interface ResponseDetails {
  readonly tabId: number;
  readonly url: string;
  /** The address the response came from. Absent (Chromium) or null (Firefox) when cached. */
  readonly ip?: string | null;
}

type ResponseListener = (details: ResponseDetails) => void;

export interface WebExtensionApi {
  readonly tabs: {
    create(properties: { url?: string; active?: boolean; windowId?: number }): Promise<BrowserTab>;
    update(tabId: number, properties: { url?: string; active?: boolean }): Promise<BrowserTab>;
    get(tabId: number): Promise<BrowserTab>;
    query(query: { active?: boolean; lastFocusedWindow?: boolean }): Promise<Array<BrowserTab>>;
    remove(tabId: number): Promise<void>;
    /** Firefox's capture of one tab, whatever its window shows. */
    captureTab?(tabId: number, options: { format: "png" }): Promise<string>;
    /** What a window shows, whichever tab that is by the time it is taken. */
    captureVisibleTab?(
      windowId: number,
      options: { format: "png" } | { format: "jpeg"; quality: number },
    ): Promise<string>;
    readonly onUpdated: BrowserEvent<
      [
        tabId: number,
        change: { status?: string; url?: string; title?: string; favIconUrl?: string },
        tab: BrowserTab,
      ]
    >;
    readonly onRemoved: BrowserEvent<[tabId: number, info: unknown]>;
    /** A tab leaving its window, or arriving in another. */
    readonly onDetached?: BrowserEvent<[tabId: number, info: unknown]>;
    readonly onAttached?: BrowserEvent<[tabId: number, info: unknown]>;
    readonly onActivated: BrowserEvent<[info: { tabId: number; windowId: number }]>;
  };
  readonly windows: {
    update(windowId: number, properties: { focused?: boolean }): Promise<unknown>;
  };
  readonly runtime: {
    readonly id: string;
    getURL(path: string): string;
    getManifest(): { readonly version: string; readonly version_name?: string };
    getPlatformInfo(): Promise<{ readonly os: string }>;
    /** Firefox and its forks only. Zen adds `zen` and keeps Firefox's name. */
    getBrowserInfo?(): Promise<{ readonly name: string; readonly zen?: unknown }>;
    /** Restarts the extension from where it was loaded. */
    reload(): void;
  };
  /** Only `getSelf`, which needs no `management` permission. */
  readonly management?: {
    getSelf(): Promise<{ readonly installType?: string }>;
  };
  readonly scripting: {
    executeScript(injection: {
      target: { tabId: number; allFrames?: boolean };
      func: (...args: Array<never>) => unknown;
      args: ReadonlyArray<unknown>;
      world?: "MAIN" | "ISOLATED";
    }): Promise<ReadonlyArray<{ readonly result?: unknown }>>;
  };
  readonly debugger?: {
    attach(target: DebuggerTarget, version: string): Promise<void>;
    detach(target: DebuggerTarget): Promise<void>;
    sendCommand(target: DebuggerTarget, method: string, params?: object): Promise<unknown>;
    readonly onEvent: BrowserEvent<[source: unknown, method: string, params: unknown]>;
    readonly onDetach: BrowserEvent<[source: unknown, reason: string]>;
  };
  readonly declarativeNetRequest?: {
    /** Every kind of request this browser's rules can name. */
    readonly ResourceType?: Readonly<Record<string, string>>;
    getSessionRules(): Promise<ReadonlyArray<NetRequestRule>>;
    updateSessionRules(options: {
      removeRuleIds?: ReadonlyArray<number>;
      addRules?: ReadonlyArray<NetRequestRule>;
    }): Promise<void>;
  };
  /** Observes requests; it cannot stop one. Safari has none. */
  readonly webRequest?: {
    readonly onResponseStarted: {
      addListener(
        listener: ResponseListener,
        filter: { urls: ReadonlyArray<string>; tabId: number },
      ): void;
      removeListener(listener: ResponseListener): void;
    };
  };
  readonly alarms?: {
    create(name: string, info: { periodInMinutes: number }): unknown;
    clear(name: string): unknown;
  };
}

export class WebExtension extends Context.Service<WebExtension, WebExtensionApi>()(
  "@t3tools/browser-extension/background/WebExtension",
) {}

/** Chromium's debugger protocol. Firefox and Safari have none. */
export class Debugger extends Context.Service<Debugger, NonNullable<WebExtensionApi["debugger"]>>()(
  "@t3tools/browser-extension/background/WebExtension/Debugger",
) {}

/** Who sent a `runtime` message: a script this extension put in a tab names that tab. */
export interface MessageSender {
  readonly id?: string;
  readonly tab?: { readonly id?: number };
}

/** The tab update that woke the worker, then every later one. */
export class TabUpdates extends Context.Service<TabUpdates, WebExtensionApi["tabs"]["onUpdated"]>()(
  "@t3tools/browser-extension/background/WebExtension/TabUpdates",
) {}

export type PageMessageEvent = BrowserEvent<[message: unknown, sender: MessageSender]>;

/** What the scripts this extension puts in pages send it. */
export class PageMessages extends Context.Service<PageMessages, PageMessageEvent>()(
  "@t3tools/browser-extension/background/WebExtension/PageMessages",
) {}

/**
 * Holds what an event fires until something listens. A message that wakes the worker is
 * delivered once, to a listener added while its entry module loads, before any layer is built.
 */
export const buffered = <Args extends ReadonlyArray<unknown>>(
  event: BrowserEvent<Args>,
): BrowserEvent<Args> => {
  const early: Array<Args> = [];
  const listeners = new Set<(...args: Args) => void>();
  event.addListener((...args) => {
    if (listeners.size === 0) early.push(args);
    for (const listener of listeners) listener(...args);
  });
  return {
    addListener: (listener) => {
      listeners.add(listener);
      for (const args of early.splice(0)) listener(...args);
    },
    removeListener: (listener) => void listeners.delete(listener),
  };
};

const FAILURES = {
  tabGone: "the tab is closed",
  pageGone: "the page navigated or closed before it answered",
  errorPage: "the tab shows the browser's own error page, so the site did not load",
  noAccess: "the browser lets no extension into this page",
  alreadyAttached: "another debugger, such as the developer tools, has the tab",
  notAttached: "the debugger let go of the tab",
  noDialog: "the page shows no dialog",
  notPlainData: "the value is not plain data; return something JSON can hold",
  tabsBusy: "the user is moving a tab; try again",
} as const;

// A browser rejects with prose alone, so the kind of failure is read from it, in one place.
// Chromium's words, then Firefox's where they differ. Safari's go unrecognised.
const FAILURE_PATTERNS: ReadonlyArray<readonly [keyof typeof FAILURES, RegExp]> = [
  ["alreadyAttached", /already attached/i],
  ["notAttached", /debugger is not attached|detached while handling/i],
  ["tabGone", /no tab with (?:given )?id|invalid tab id/i],
  ["errorPage", /showing error page/i],
  ["pageGone", /navigated or closed|frame .*was removed|destroyed before query/i],
  ["noAccess", /cannot access|cannot attach|cannot be scripted|missing host permission/i],
  ["noDialog", /no dialog is showing/i],
  ["notPlainData", /reference chain is too long|couldn't be returned by value/i],
  ["tabsBusy", /tabs cannot be edited right now/i],
];

export class WebExtensionError extends Schema.TaggedError<WebExtensionError>()(
  "WebExtensionError",
  {
    /** The API or debugger command that was called. */
    api: Schema.String,
    failure: Schema.Literals([
      "tabGone",
      "pageGone",
      "errorPage",
      "noAccess",
      "alreadyAttached",
      "notAttached",
      "noDialog",
      "notPlainData",
      "tabsBusy",
      "other",
    ]),
    cause: Schema.Defect(),
  },
) {
  static fromCause(api: string, cause: unknown) {
    const text = cause instanceof Error ? cause.message : String(cause);
    const failure = FAILURE_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
    return new WebExtensionError({ api, failure, cause });
  }

  override get message(): string {
    return this.failure === "other"
      ? `${this.api} failed.`
      : `${this.api} failed: ${FAILURES[this.failure]}.`;
  }
}

/** Calls a WebExtension API that returns a promise; its rejection is the typed failure. */
export const call = <A>(api: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => WebExtensionError.fromCause(api, cause),
  });

/** Every firing of a browser event, for as long as the stream runs. */
export const listen = <Args extends ReadonlyArray<unknown>>(event: BrowserEvent<Args>) =>
  Stream.callback<Args>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (...args: Args) => void Queue.offerUnsafe(queue, args);
        event.addListener(listener);
        return listener;
      }),
      (listener) => Effect.sync(() => event.removeListener(listener)),
    ),
  );
