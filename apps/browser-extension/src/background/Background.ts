import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { PAIR_BROWSER_EXTRA_LINK_PARAM, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as HttpClient from "effect/http/HttpClient";

import { PopupRequestError, PopupRpcs } from "../shared/PopupRpc.ts";
import * as Automation from "./Automation.ts";
import * as Connections from "./Connections.ts";
import * as Dpop from "./Dpop.ts";
import * as LiveView from "./LiveView.ts";
import { PageEngine } from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import * as PageEngineDom from "./PageEngineDom.ts";
import { canServe, HOSTED_APP_ORIGIN } from "./PagePolicy.ts";
import * as Pairing from "./Pairing.ts";
import { type BrowserTab, call, listen, WebExtension } from "./WebExtension.ts";
import * as WorkerState from "./WorkerState.ts";

/** Wakes the worker to redial while an environment is paired and the browser has stopped it. */
const WAKE_ALARM = "t3-redial";

/**
 * Runs in a T3 Code page, in the page's own world, when the user asks the popup to pair with
 * the open tab. Self-contained: the browser serializes it. The page offers a pairing link
 * through `window.__T3_BROWSER_HOST_BRIDGE__`, or is itself a pairing link.
 */
async function readPairingLinkInPage(): Promise<string | null> {
  const bridge = (
    window as {
      __T3_BROWSER_HOST_BRIDGE__?: { version?: number; createPairingLink?: () => unknown };
    }
  ).__T3_BROWSER_HOST_BRIDGE__;
  if (bridge?.version === 1 && typeof bridge.createPairingLink === "function") {
    const link = await bridge.createPairingLink();
    return typeof link === "string" ? link : null;
  }
  return /[#&]token=/.test(location.hash) ? location.href : null;
}

/**
 * Runs in every page that finishes loading, until it learns whether the page is a T3 Code app
 * that offers to pair. Self-contained: the browser serializes it. Anything else answers at once.
 */
async function waitForPairingBridge(): Promise<boolean> {
  if (document.querySelector('meta[name="t3code-app"]') === null) return false;
  const ready = () => document.documentElement.dataset.t3BrowserHostBridge === "1";
  if (ready()) return true;
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!ready()) return;
      observer.disconnect();
      clearTimeout(timer);
      resolve(true);
    });
    // A signed-out page never offers; the next load asks again.
    // oxlint-disable-next-line effecttsgo/global-timers -- runs in the page, which has no Effect runtime.
    const timer = setTimeout(() => {
      observer.disconnect();
      resolve(false);
    }, 30_000);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-t3-browser-host-bridge"],
    });
  });
}

/** The page T3 Code opens to pair a browser, whose hash carries the link and then the outcome. */
const PAIR_BROWSER_PATH = "/pair-browser";

const originOf = (href: string) => {
  try {
    return new URL(href).origin;
  } catch {
    return null;
  }
};

const isPairBrowserPage = (href: string) => {
  try {
    return new URL(href).pathname === PAIR_BROWSER_PATH;
  } catch {
    return false;
  }
};

const refuse = (message: string) => new PopupRequestError({ message });

const layerPopup = PopupRpcs.toLayer(
  Effect.gen(function* () {
    const api = yield* WebExtension;
    const state = yield* WorkerState.WorkerState;
    const automation = yield* Automation.Automation;
    const connections = yield* Connections.Connections;
    const dpop = yield* Dpop.Dpop;
    const httpClient = yield* HttpClient.HttpClient;
    const browser = yield* Connections.describeBrowser;

    const pair = Effect.fn("Background.pair")(function* (link: string) {
      const paired = yield* Pairing.pair({
        link,
        clientLabel: browser.label,
        os: browser.os,
        known: (yield* state.get).environments,
      }).pipe(
        Effect.provideService(Dpop.Dpop, dpop),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.mapError((error) => refuse(error.message)),
      );
      const origin = new URL(paired.httpBaseUrl).origin;
      yield* state.update((current) => ({
        ...current,
        environments: [
          ...current.environments.filter((known) => known.environmentId !== paired.environmentId),
          paired,
        ],
        dismissedOrigins: current.dismissedOrigins.filter((dismissed) => dismissed !== origin),
      }));
      yield* connections.connect(paired.environmentId);
    });

    const patchEnvironment = (
      environmentId: string,
      patch: (paired: WorkerState.PairedEnvironment) => WorkerState.PairedEnvironment,
    ) =>
      state.update((current) => ({
        ...current,
        environments: current.environments.map((paired) =>
          paired.environmentId === environmentId ? patch(paired) : paired,
        ),
      }));

    const noLink = refuse(
      "The open tab is not a T3 Code page that can pair. Paste a pairing link.",
    );

    /** The pairing link a T3 Code page in `tab` offers for its own server. */
    const readLinkFromTab = Effect.fn("Background.readLinkFromTab")(function* (
      tab: BrowserTab | undefined,
    ) {
      const tabId = tab?.id;
      if (tabId === undefined) return yield* noLink;
      const [frame] = yield* call("scripting.executeScript", () =>
        api.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: readPairingLinkInPage,
          args: [],
        }),
      ).pipe(Effect.mapError(() => noLink));
      const link = frame?.result;
      if (typeof link !== "string") return yield* noLink;
      // Any page can claim to be T3 Code. One that is not the hosted app may only offer itself,
      // which the user is looking at, never some other server.
      const target = yield* Effect.try({
        try: () => ({
          tab: new URL(tab?.url ?? "").origin,
          environment: new URL(resolveRemotePairingTarget({ pairingUrl: link }).httpBaseUrl).origin,
        }),
        catch: () => noLink,
      });
      if (target.tab !== HOSTED_APP_ORIGIN && target.tab !== target.environment) {
        return yield* noLink;
      }
      return link;
    });

    const pairFromActiveTab = Effect.fn("Background.pairFromActiveTab")(function* () {
      const [tab] = yield* call("tabs.query", () =>
        api.tabs.query({ active: true, lastFocusedWindow: true }),
      ).pipe(Effect.mapError(() => noLink));
      // Safari shows a page's address only once the user lets the extension at it, which this
      // click does, so a pairing page it could not see on load is paired from here, links and all.
      const url = tab?.url === undefined ? null : originOf(tab.url) && new URL(tab.url);
      if (
        tab?.id !== undefined &&
        url &&
        url.pathname === PAIR_BROWSER_PATH &&
        isLocalLoopbackHost(url.hostname)
      ) {
        return yield* pairFromLocalPage({ ...tab, id: tab.id }, url);
      }
      yield* pair(yield* readLinkFromTab(tab));
    });

    const clearOffer = (origin: string) =>
      state.update((current) => ({
        ...current,
        pairingOffers: current.pairingOffers.filter((offer) => offer.origin !== origin),
      }));

    /** Pairs with the T3 Code an offer came from, by its link or by asking its tab again. */
    const acceptOffer = Effect.fn("Background.acceptOffer")(function* (origin: string) {
      const offer = (yield* state.get).pairingOffers.find((known) => known.origin === origin);
      if (offer === undefined) return;
      const link =
        offer.link ??
        (yield* call("tabs.get", () => api.tabs.get(offer.tabId)).pipe(
          Effect.mapError(() => refuse("The T3 Code tab that offered to pair is closed.")),
          Effect.flatMap(readLinkFromTab),
        ));
      yield* clearOffer(origin);
      yield* pair(link);
      if (offer.link !== null) yield* showPairResult(offer.tabId, origin, undefined);
    });

    /** Rewrites a `/pair-browser` tab's hash, which that page shows as the outcome. */
    const showPairResult = (tabId: number, origin: string, error: string | undefined) =>
      call("tabs.update", () =>
        api.tabs.update(tabId, {
          url: `${origin}${PAIR_BROWSER_PATH}#${error === undefined ? "paired" : `error=${encodeURIComponent(error)}`}`,
        }),
      ).pipe(Effect.ignore);

    // A page or link on this machine pairs on its own: no website can stand up a server there.
    // One from another machine could be any site claiming to be T3 Code, so the user is asked.
    const pairOrOffer = Effect.fn("Background.pairOrOffer")(function* (
      tab: BrowserTab & { readonly id: number },
      origin: string,
      link: string | null,
    ) {
      if (isLocalLoopbackHost(new URL(origin).hostname)) {
        return yield* pair(link ?? (yield* readLinkFromTab(tab)));
      }
      yield* state.update((current) =>
        current.pairingOffers.some((offer) => offer.origin === origin)
          ? current
          : {
              ...current,
              pairingOffers: [...current.pairingOffers, { origin, tabId: tab.id, link }],
            },
      );
    });

    const isPairedAt = (current: WorkerState.State, origin: string) =>
      current.environments.some(
        (paired) => !paired.revoked && new URL(paired.httpBaseUrl).origin === origin,
      );

    /**
     * A pairing page from T3 Code on this computer: its own environment, then the others it lists.
     * Any site can send the browser to this URL with a hash of its making, so the listed links
     * count only once the page's own one-time token pairs: only this computer's T3 Code can mint it.
     */
    const pairFromLocalPage = Effect.fn("Background.pairFromLocalPage")(function* (
      tab: BrowserTab & { readonly id: number },
      url: URL,
    ) {
      const local = yield* Effect.result(pair(url.href));
      if (local._tag === "Failure") {
        return yield* showPairResult(tab.id, url.origin, local.failure.message);
      }
      const current = yield* state.get;
      const failures: Array<string> = [];
      for (const link of new URLSearchParams(url.hash.slice(1)).getAll(
        PAIR_BROWSER_EXTRA_LINK_PARAM,
      )) {
        const origin = originOf(link);
        if (origin === null) {
          failures.push("One of the links is not a pairing link.");
          continue;
        }
        if (isPairedAt(current, origin)) continue;
        const result = yield* Effect.result(pair(link));
        if (result._tag === "Failure") failures.push(result.failure.message);
      }
      yield* showPairResult(
        tab.id,
        url.origin,
        failures.length === 0 ? undefined : failures.join(" "),
      );
    });

    // Origins already asked for a link in this run, so a page that fails to pair is not asked
    // for a new one on every load.
    const attempted = new Set<string>();
    const autoPair = Effect.fn("Background.autoPair")(function* (
      tab: BrowserTab & { readonly id: number },
      url: URL,
    ) {
      const { origin } = url;
      const pairingPage = url.pathname === PAIR_BROWSER_PATH && /[#&]token=/.test(url.hash);
      // Opened from Set up, so it pairs even an origin the user once said "not now" to.
      if (pairingPage && isLocalLoopbackHost(url.hostname)) {
        return yield* pairFromLocalPage(tab, url);
      }
      const current = yield* state.get;
      if (
        isPairedAt(current, origin) ||
        current.dismissedOrigins.includes(origin) ||
        current.pairingOffers.some((offer) => offer.origin === origin)
      ) {
        return;
      }
      if (pairingPage) return yield* pairOrOffer(tab, origin, url.href);
      if (attempted.has(origin)) return;
      const [frame] = yield* call("scripting.executeScript", () =>
        api.scripting.executeScript({
          target: { tabId: tab.id },
          func: waitForPairingBridge,
          args: [],
        }),
      );
      if (frame?.result !== true) return;
      attempted.add(origin);
      yield* pairOrOffer(tab, origin, null);
    });

    const pageChecks = yield* FiberMap.make<number>();
    const checkPage = (tab: BrowserTab & { readonly id: number }, href: string) => {
      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return Effect.void;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return Effect.void;
      return FiberMap.run(
        pageChecks,
        tab.id,
        autoPair(tab, url).pipe(
          Effect.catchCause((cause) => Effect.logDebug("automatic pairing skipped", { cause })),
        ),
      );
    };
    // A pairing page opened before the extension was installed, or before the browser restarted,
    // is still waiting. Only its URL is read: the worker starts often, and pages are not probed.
    yield* call("tabs.query", () => api.tabs.query({})).pipe(
      Effect.orElseSucceed((): ReadonlyArray<BrowserTab> => []),
      Effect.flatMap((tabs) =>
        Effect.forEach(
          tabs,
          (tab) =>
            tab.id !== undefined && tab.url !== undefined && isPairBrowserPage(tab.url)
              ? checkPage({ ...tab, id: tab.id }, tab.url)
              : Effect.void,
          { discard: true },
        ),
      ),
    );
    yield* listen(api.tabs.onUpdated).pipe(
      Stream.runForEach(([tabId, change, tab]) =>
        change.status !== "complete" || tab.url === undefined
          ? Effect.void
          : checkPage({ ...tab, id: tabId }, tab.url),
      ),
      Effect.forkScoped,
    );

    return {
      Snapshot: () =>
        state.changes.pipe(
          // The popup is open over one tab, so each change asks again what that tab is.
          Stream.mapEffect((current) =>
            call("tabs.query", () =>
              api.tabs.query({ active: true, lastFocusedWindow: true }),
            ).pipe(
              Effect.orElseSucceed((): ReadonlyArray<BrowserTab> => []),
              Effect.map(([active]) =>
                WorkerState.toPopupSnapshot(
                  current,
                  (paired) => canServe(paired, api),
                  (paired) => Automation.judgeHandOver(current, paired, active).allowed,
                ),
              ),
            ),
          ),
        ),
      PairFromLink: ({ link }) => pair(link),
      PairFromActiveTab: () => pairFromActiveTab(),
      AcceptPairingOffer: ({ origin }) => acceptOffer(origin),
      DismissPairingOffer: ({ origin }) =>
        state.update((current) => ({
          ...current,
          pairingOffers: current.pairingOffers.filter((offer) => offer.origin !== origin),
          dismissedOrigins: [...current.dismissedOrigins, origin],
        })),
      SetEnvironmentEnabled: ({ environmentId, enabled }) =>
        patchEnvironment(environmentId, (paired) => ({ ...paired, enabled })).pipe(
          Effect.andThen(
            enabled ? connections.connect(environmentId) : connections.disconnect(environmentId),
          ),
        ),
      // Tabs opened under the other answer are kept off the network, or not, as it said. The
      // socket goes first and takes its requests with it, so one that is opening a tab cannot
      // add it after the sweep. The environment hears of the answer in the next hello.
      SetLocalNetwork: ({ environmentId, allowed }) =>
        connections
          .disconnect(environmentId)
          .pipe(
            Effect.andThen(
              patchEnvironment(environmentId, (paired) => ({ ...paired, localNetwork: allowed })),
            ),
            Effect.andThen(automation.closeEnvironment(environmentId)),
            Effect.andThen(connections.connect(environmentId)),
          ),
      ForgetAllowedOrigin: ({ environmentId, origin }) =>
        patchEnvironment(environmentId, (paired) => ({
          ...paired,
          allowedOrigins: paired.allowedOrigins.filter((allowed) => allowed !== origin),
        })),
      RemoveEnvironment: ({ environmentId }) =>
        connections.disconnect(environmentId).pipe(
          Effect.andThen(automation.closeEnvironment(environmentId)),
          Effect.andThen(
            state.update((current) => {
              const { [environmentId]: _connection, ...connections } = current.connections;
              const kept = <T extends { readonly environmentId: string }>(
                entries: ReadonlyArray<T>,
              ) => entries.filter((entry) => entry.environmentId !== environmentId);
              const removed = current.environments.find(
                (paired) => paired.environmentId === environmentId,
              );
              return {
                ...current,
                // Its T3 Code tab would pair it again on its next load otherwise.
                dismissedOrigins:
                  removed === undefined
                    ? current.dismissedOrigins
                    : [...current.dismissedOrigins, new URL(removed.httpBaseUrl).origin],
                environments: kept(current.environments),
                tabs: kept(current.tabs),
                approvals: kept(current.approvals),
                allowances: kept(current.allowances),
                connections,
              };
            }),
          ),
        ),
      // Each environment hears the new name in the hello of a fresh socket.
      SetBrowserName: ({ name }) =>
        state
          .modify((current) => {
            const browserName = name.trim() === "" ? null : name.trim();
            return [current.environments, { ...current, browserName }] as const;
          })
          .pipe(
            Effect.flatMap((environments) =>
              Effect.forEach(
                environments.filter((paired) => paired.enabled && !paired.revoked),
                (paired) => connections.connect(paired.environmentId),
                { discard: true },
              ),
            ),
          ),
      DecideOrigin: ({ approvalId, decision }) => automation.decide(approvalId, decision),
      FocusAgentTab: ({ tabId }) => automation.focusTab(tabId),
      CloseAgentTab: ({ tabId }) => automation.closeTab(tabId),
      HandOverActiveTab: ({ environmentId }) =>
        automation
          .handOver(environmentId)
          .pipe(Effect.mapError((failure) => refuse(failure.message))),
      TakeBackAgentTab: ({ tabId }) => automation.takeBack(tabId),
    };
  }),
);

/** Sets the alarm only while there is an environment to redial. */
const layerWakeAlarm = Layer.effectDiscard(
  Effect.gen(function* () {
    const { alarms } = yield* WebExtension;
    const state = yield* WorkerState.WorkerState;
    if (alarms === undefined) return;
    yield* state.changes.pipe(
      Stream.map((current) =>
        current.environments.some((paired) => paired.enabled && !paired.revoked),
      ),
      Stream.changes,
      Stream.runForEach((wanted) =>
        Effect.sync(() =>
          wanted ? alarms.create(WAKE_ALARM, { periodInMinutes: 1 }) : alarms.clear(WAKE_ALARM),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

/** Chromium has the debugger protocol; Firefox and Safari script the page instead. */
const layerPageEngine: Layer.Layer<PageEngine, never, WebExtension> = Layer.unwrap(
  Effect.map(Effect.service(WebExtension), (api) =>
    api.debugger === undefined ? PageEngineDom.layer(api) : PageEngineCdp.layer(api, api.debugger),
  ),
);

/**
 * The whole service worker: the popup's handlers, a socket to each paired environment, and
 * the agent tabs. The host provides the browser's API, its storage for data, for this run of
 * the browser and for the signing key, HTTP and WebSocket.
 */
export const layer = Layer.mergeAll(layerPopup, layerWakeAlarm).pipe(
  Layer.provide(Connections.layer),
  Layer.provide(LiveView.layer),
  Layer.provide(Automation.layer),
  Layer.provide(layerPageEngine),
  Layer.provide(Dpop.layer),
  Layer.provideMerge(WorkerState.layer),
  Layer.provide(Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto)),
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);
