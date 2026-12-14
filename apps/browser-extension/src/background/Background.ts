import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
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
import { PageEngine } from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import * as PageEngineDom from "./PageEngineDom.ts";
import { canServe, HOSTED_APP_ORIGIN } from "./PagePolicy.ts";
import * as Pairing from "./Pairing.ts";
import { type BrowserTab, call, WebExtension } from "./WebExtension.ts";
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
      yield* state.update((current) => ({
        ...current,
        environments: [
          ...current.environments.filter((known) => known.environmentId !== paired.environmentId),
          paired,
        ],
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

    const pairFromActiveTab = Effect.fn("Background.pairFromActiveTab")(function* () {
      const noLink = refuse(
        "The open tab is not a T3 Code page that can pair. Paste a pairing link.",
      );
      const [tab] = yield* call("tabs.query", () =>
        api.tabs.query({ active: true, lastFocusedWindow: true }),
      ).pipe(Effect.mapError(() => noLink));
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
      yield* pair(link);
    });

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
              return {
                browserName: current.browserName,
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
  Layer.provide(Automation.layer),
  Layer.provide(layerPageEngine),
  Layer.provide(Dpop.layer),
  Layer.provideMerge(WorkerState.layer),
  Layer.provide(Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto)),
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);
