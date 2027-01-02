import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { PAIR_BROWSER_EXTRA_LINK_PARAM, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as HttpClient from "effect/http/HttpClient";

import { PopupRequestError, PopupRpcs } from "../shared/PopupRpc.ts";
import * as Automation from "./Automation.ts";
import * as Connections from "./Connections.ts";
import * as Dpop from "./Dpop.ts";
import * as PageEngine from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import * as PageEngineDom from "./PageEngineDom.ts";
import { canServe, HOSTED_APP_ORIGIN } from "./PagePolicy.ts";
import * as Pairing from "./Pairing.ts";
import * as WebExtension from "./WebExtension.ts";
import { type BrowserTab, call, listen } from "./WebExtension.ts";
import * as WorkerState from "./WorkerState.ts";

/** Wakes the worker to redial while an environment is paired and the browser has stopped it. */
const WAKE_ALARM = "t3-redial";

/**
 * Runs in a T3 Code page, in the page's own world, when the user asks the popup to pair with
 * the open tab. Self-contained: the browser serializes it. The page offers a pairing link
 * through `window.__T3_BROWSER_HOST_BRIDGE__`, or is itself a pairing link. The tab can go to
 * another site before this runs, so the document itself says whether it is on `origin`.
 */
async function readPairingLinkInPage(origin: string): Promise<string | null> {
  if (location.origin !== origin) return null;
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

const isPairBrowserPath = ({ pathname }: URL) =>
  pathname === PAIR_BROWSER_PATH || pathname === `${PAIR_BROWSER_PATH}/`;

const pairsWithItself = (url: URL) => {
  try {
    const { httpBaseUrl } = resolveRemotePairingTarget({ pairingUrl: url.href });
    return originOf(httpBaseUrl) === url.origin;
  } catch {
    return false;
  }
};

const isLocalPage = (href: string) => {
  try {
    return isLocalLoopbackHost(new URL(href).hostname);
  } catch {
    return false;
  }
};

const isPairBrowserPage = (href: string) => {
  try {
    return isPairBrowserPath(new URL(href));
  } catch {
    return false;
  }
};

const layerPopup = PopupRpcs.toLayer(
  Effect.gen(function* () {
    const api = yield* WebExtension.WebExtension;
    const state = yield* WorkerState.WorkerState;
    const tabUpdates = yield* WebExtension.TabUpdates;
    const automation = yield* Automation.Automation;
    const connections = yield* Connections.Connections;
    const dpop = yield* Dpop.Dpop;
    const httpClient = yield* HttpClient.HttpClient;
    const browser = yield* Connections.describeBrowser;

    // One at a time: each checks the environment against those already paired, and two at once
    // could both find it new and pair it at different addresses.
    const pairing = yield* Semaphore.make(1);
    // A removal wins over every pairing asked for before it, whether running or still queued.
    let removals = 0;
    const removedAt = new Map<string, number>();
    const pairAskedAt = Effect.fn("Background.pair")(function* (link: string, askedAt: number) {
      const { environments: known } = yield* state.get;
      const paired = yield* Pairing.pair({
        link,
        clientLabel: browser.label,
        os: browser.os,
        known,
      }).pipe(
        Effect.provideService(Dpop.Dpop, dpop),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.mapError((error) => new PopupRequestError({ message: error.message })),
      );
      if ((removedAt.get(paired.environmentId) ?? 0) > askedAt) {
        return yield* new PopupRequestError({
          message: `You removed "${paired.label}" while it was being paired.`,
        });
      }
      const origin = new URL(paired.httpBaseUrl).origin;
      const find = (environments: ReadonlyArray<WorkerState.PairedEnvironment>) =>
        environments.find(({ environmentId }) => environmentId === paired.environmentId);
      // What the user changed while the server answered stays as they left it.
      const withCurrentChoices = ({ environments }: WorkerState.State) => {
        const now = find(environments);
        if (now === undefined) return paired;
        const { localNetwork, allowedOrigins, enabled } = now;
        const switched = find(known)?.enabled !== enabled;
        return { ...paired, localNetwork, allowedOrigins, ...(switched ? { enabled } : {}) };
      };
      yield* state.update((current) => ({
        ...current,
        environments: [
          ...current.environments.filter(
            ({ environmentId }) => environmentId !== paired.environmentId,
          ),
          withCurrentChoices(current),
        ],
        removedEnvironments: current.removedEnvironments.filter(
          (removed) => removed !== paired.environmentId,
        ),
        dismissedOrigins: current.dismissedOrigins.filter((dismissed) => dismissed !== origin),
      }));
      // An environment keeps the session of a browser that pairs again, so the open socket is
      // still good, and dropping it would fail what agents are doing in it.
      if ((yield* state.get).connections[paired.environmentId] === "connected") return;
      yield* connections.connect(paired.environmentId);
    }, pairing.withPermits(1));
    const pair = (link: string) => Effect.suspend(() => pairAskedAt(link, removals));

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

    const noLink = new PopupRequestError({
      message: "The open tab is not a T3 Code page that can pair. Paste a pairing link.",
    });

    /** The pairing link a T3 Code page in `tab` offers for its own server. */
    const readLinkFromTab = Effect.fn("Background.readLinkFromTab")(function* (
      tab: BrowserTab | undefined,
    ) {
      const tabId = tab?.id;
      const origin = originOf(tab?.url ?? "");
      if (tabId === undefined || origin === null) return yield* noLink;
      const [frame] = yield* call("scripting.executeScript", () =>
        api.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: readPairingLinkInPage as (...args: Array<never>) => unknown,
          args: [origin],
        }),
      ).pipe(Effect.mapError(() => noLink));
      const link = frame?.result;
      if (typeof link !== "string") return yield* noLink;
      // Any page can claim to be T3 Code. One that is not the hosted app may only offer itself,
      // which the user is looking at, never some other server.
      const environment = yield* Effect.try({
        try: () => new URL(resolveRemotePairingTarget({ pairingUrl: link }).httpBaseUrl).origin,
        catch: () => noLink,
      });
      if (origin !== HOSTED_APP_ORIGIN && origin !== environment) return yield* noLink;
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
        isPairBrowserPath(url) &&
        pairsWithItself(url) &&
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
      if (offer.link !== null) {
        yield* clearOffer(origin);
        yield* pair(offer.link).pipe(
          Effect.tapError((error) => showPairResult(offer.tabId, origin, error.message)),
        );
        return yield* showPairResult(offer.tabId, origin, undefined);
      }
      const tab = yield* call("tabs.get", () => api.tabs.get(offer.tabId)).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("the tab that offered to pair is gone", { cause }),
        ),
        Effect.mapError(
          () =>
            new PopupRequestError({ message: "The T3 Code tab that offered to pair is closed." }),
        ),
      );
      // The tab may show another site by now, which the user did not agree to.
      if (originOf(tab.url ?? "") !== origin) return yield* noLink;
      const link = yield* readLinkFromTab(tab);
      yield* clearOffer(origin);
      yield* pair(link);
    });

    /** Rewrites a `/pair-browser` tab's hash, which that page shows as the outcome. */
    const showPairResult = (tabId: number, origin: string, error: string | undefined) =>
      call("tabs.get", () => api.tabs.get(tabId)).pipe(
        // The user may have taken the tab elsewhere while the pairing waited for them.
        Effect.filterOrFail(
          (tab) => originOf(tab.url ?? "") === origin && isPairBrowserPage(tab.url ?? ""),
          () => noLink,
        ),
        Effect.andThen(
          call("tabs.update", () =>
            api.tabs.update(tabId, {
              url: `${origin}${PAIR_BROWSER_PATH}#${error === undefined ? "paired" : `error=${encodeURIComponent(error)}`}`,
            }),
          ),
        ),
        Effect.ignore,
      );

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
      yield* state.update((current) => ({
        ...current,
        pairingOffers: [
          ...current.pairingOffers.filter((offer) => offer.origin !== origin),
          { origin, tabId: tab.id, link },
        ],
      }));
    });

    const pairedAt = (current: WorkerState.State, origin: string) =>
      current.environments.find(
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
      const askedAt = removals;
      const local = yield* Effect.result(pairAskedAt(url.href, askedAt));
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
        const known = pairedAt(current, origin);
        if (known !== undefined) {
          if (!known.enabled) {
            failures.push(`"${known.label}" is paused. Resume it in the T3 Code extension.`);
          }
          continue;
        }
        const result = yield* Effect.result(pairAskedAt(link, askedAt));
        if (result._tag === "Failure") failures.push(result.failure.message);
      }
      yield* showPairResult(
        tab.id,
        url.origin,
        failures.length === 0 ? undefined : failures.join(" "),
      );
    });

    /**
     * Whether the user disconnected or removed the environment at `origin`, which then waits to
     * be paired by hand. Asked by id: it may answer on another port or name than it was paired at.
     */
    const wasTurnedAway = Effect.fn("Background.wasTurnedAway")(function* (origin: string) {
      const { environmentId } = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: origin,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      const { environments, removedEnvironments } = yield* state.get;
      return (
        removedEnvironments.includes(environmentId) ||
        environments.some((paired) => paired.environmentId === environmentId)
      );
    });

    // Origins already asked for a link in this run, so a page that fails to pair is not asked
    // for a new one on every load.
    const attempted = new Set<string>();
    const autoPair = Effect.fn("Background.autoPair")(function* (
      tab: BrowserTab & { readonly id: number },
      url: URL,
    ) {
      yield* Effect.annotateCurrentSpan({ tabId: tab.id });
      const { origin } = url;
      const pairingPage = isPairBrowserPath(url) && /[#&]token=/.test(url.hash);
      // A link can name another server to pair with, which its own origin says nothing about.
      if (pairingPage && !pairsWithItself(url)) return;
      // Opened from Set up, so it pairs even an origin the user once said "not now" to.
      if (pairingPage && isLocalLoopbackHost(url.hostname)) {
        return yield* pairFromLocalPage(tab, url);
      }
      const current = yield* state.get;
      if (pairingPage) {
        // The user asked for this page, so it offers whatever they answered before, and in
        // place of an offer that another tab of this T3 Code made without a link. One they
        // paused is theirs to resume, which accepting the offer does.
        return pairedAt(current, origin)?.enabled === true
          ? yield* showPairResult(tab.id, origin, undefined)
          : yield* pairOrOffer(tab, origin, url.href);
      }
      if (
        pairedAt(current, origin) !== undefined ||
        current.dismissedOrigins.includes(origin) ||
        current.pairingOffers.some((offer) => offer.origin === origin) ||
        attempted.has(origin)
      ) {
        return;
      }
      const [frame] = yield* call("scripting.executeScript", () =>
        api.scripting.executeScript({
          target: { tabId: tab.id },
          func: waitForPairingBridge,
          args: [],
        }),
      );
      if (frame?.result !== true) return;
      attempted.add(origin);
      if (isLocalLoopbackHost(url.hostname) && (yield* wasTurnedAway(origin))) return;
      yield* pairOrOffer(tab, origin, null);
    });

    const pageChecks = yield* FiberMap.make<number>();
    const checking = new Map<number, string>();
    // A page found while it loads is reported again once it has. Starting over would spend its
    // one-time token twice.
    const isChecking = (tabId: number, href: string) =>
      checking.get(tabId) === href && FiberMap.hasUnsafe(pageChecks, tabId);
    // Untraced: called for every page that loads.
    const checkPage = Effect.fnUntraced(function* (
      tab: BrowserTab & { readonly id: number },
      href: string,
    ) {
      if (!/^https?:/.test(href) || originOf(href) === null || isChecking(tab.id, href)) return;
      checking.set(tab.id, href);
      yield* FiberMap.run(
        pageChecks,
        tab.id,
        autoPair(tab, new URL(href)).pipe(
          Effect.catchCause((cause) => Effect.logDebug("automatic pairing skipped", { cause })),
        ),
      );
    });
    // A pairing page opened before the extension was installed, or before the browser restarted,
    // is still waiting. Only its URL is read: the worker starts often, and pages are not probed.
    const checkWaitingPages = (waits: (url: string) => boolean) =>
      call("tabs.query", () => api.tabs.query({})).pipe(
        Effect.orElseSucceed((): ReadonlyArray<BrowserTab> => []),
        Effect.flatMap((tabs) =>
          Effect.forEach(
            tabs,
            (tab) =>
              tab.id !== undefined && tab.url !== undefined && waits(tab.url)
                ? checkPage({ ...tab, id: tab.id }, tab.url)
                : Effect.void,
            { discard: true },
          ),
        ),
      );
    if ((yield* state.get).agreed) yield* checkWaitingPages(isPairBrowserPage);
    // An offer without a link needs its tab, so it goes with it and another tab may offer.
    yield* listen(api.tabs.onRemoved).pipe(
      Stream.runForEach(([tabId]) =>
        state
          .modify((current) => {
            const gone = current.pairingOffers.filter(
              (offer) => offer.tabId === tabId && offer.link === null,
            );
            return [
              gone,
              gone.length === 0
                ? current
                : {
                    ...current,
                    pairingOffers: current.pairingOffers.filter((offer) => !gone.includes(offer)),
                  },
            ] as const;
          })
          .pipe(
            Effect.map((gone) => {
              for (const { origin } of gone) attempted.delete(origin);
            }),
          ),
      ),
      Effect.forkScoped,
    );
    yield* listen(tabUpdates).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* ([tabId, change, tab]) {
          if (change.status !== "complete" || tab.url === undefined) return;
          if (!(yield* state.get).agreed) return;
          yield* checkPage({ ...tab, id: tabId }, tab.url);
        }),
      ),
      Effect.forkScoped,
    );

    return {
      Snapshot: () =>
        state.changes.pipe(
          // The popup is open over one tab, so each change asks again what that tab is.
          Stream.mapEffect((current) =>
            (current.agreed
              ? call("tabs.query", () =>
                  api.tabs.query({ active: true, lastFocusedWindow: true }),
                ).pipe(Effect.orElseSucceed((): ReadonlyArray<BrowserTab> => []))
              : Effect.succeed<ReadonlyArray<BrowserTab>>([])
            ).pipe(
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
      // T3 Code may be open here already, and what loaded before the answer was not looked at.
      Agree: () =>
        state
          .update((current) => ({ ...current, agreed: true }))
          .pipe(
            Effect.andThen(checkWaitingPages((url) => isPairBrowserPage(url) || isLocalPage(url))),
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
        Effect.sync(() => removedAt.set(environmentId, ++removals)).pipe(
          Effect.andThen(connections.disconnect(environmentId)),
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
              const site = removed === undefined ? null : new URL(removed.httpBaseUrl);
              return {
                ...current,
                // Its T3 Code tab would pair it, or offer to, on its next load otherwise.
                ...(site === null
                  ? {}
                  : isLocalLoopbackHost(site.hostname)
                    ? { removedEnvironments: [...current.removedEnvironments, environmentId] }
                    : { dismissedOrigins: [...current.dismissedOrigins, site.origin] }),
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
          .pipe(Effect.mapError((failure) => new PopupRequestError({ message: failure.message }))),
      TakeBackAgentTab: ({ tabId }) => automation.takeBack(tabId),
    };
  }),
);

/** Sets the alarm only while there is an environment to redial. */
const layerWakeAlarm = Layer.effectDiscard(
  Effect.gen(function* () {
    const { alarms } = yield* WebExtension.WebExtension;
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

/**
 * Chromium has the debugger protocol; Firefox and Safari script the page instead. The Chrome Web
 * Store lets text run as code only through that protocol, so its build leaves the other engine,
 * which runs text itself, out of the bundle.
 */
const layerPageEngine: Layer.Layer<PageEngine.PageEngine, never, WebExtension.WebExtension> =
  Layer.unwrap(
    Effect.map(Effect.service(WebExtension.WebExtension), (api) =>
      api.debugger === undefined
        ? typeof __T3_STORE_BUILD__ === "boolean" && __T3_STORE_BUILD__
          ? Layer.effect(
              PageEngine.PageEngine,
              Effect.die("This build needs Chromium's debugger API."),
            )
          : PageEngineDom.layer
        : PageEngineCdp.layer.pipe(
            Layer.provide(Layer.succeed(WebExtension.Debugger)(api.debugger)),
          ),
    ),
  );

/**
 * The whole service worker: the popup's handlers, a socket to each paired environment, and
 * the agent tabs. The host provides the browser's API, its storage for data, for this run of
 * the browser and for the signing key, HTTP and WebSocket.
 */
export const layer = Layer.mergeAll(layerPopup, layerWakeAlarm).pipe(
  Layer.provide(Connections.layer),
  Layer.provide(Automation.layer),
  Layer.provide(layerPageEngine),
  Layer.provide(Dpop.layer),
  Layer.provideMerge(WorkerState.layer),
  Layer.provide(Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto)),
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);
