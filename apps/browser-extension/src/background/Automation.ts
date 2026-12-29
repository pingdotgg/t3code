import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ExternalBrowserOriginDecision,
  ExternalBrowserWsClientMessage,
} from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PreviewAutomationClickInput,
  PreviewAutomationDialogInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationHandoffInput,
  PreviewAutomationHoverInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  type PreviewAutomationOperation,
  PreviewAutomationPressInput,
  type PreviewAutomationRequest,
  PreviewAutomationResizeInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSelectInput,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSnapshotInput,
  PreviewAutomationTypeInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";

import type { ElementTarget } from "./pageAgent.ts";
import {
  AutomationFailure,
  executionFailure,
  fromApiError,
  isMoved,
  OPAQUE_ORIGIN,
  PageEngine,
  type PageTarget,
} from "./PageEngine.ts";
import {
  BLANK_PAGE,
  CANNOT_SERVE,
  canServe,
  isPrivateAddress,
  judgePage,
  type PageVerdict,
  networkResourceTypes,
  PRIVATE_NETWORK_RULE_IDS,
  privateNetworkRules,
  protectedTabIds,
} from "./PagePolicy.ts";
import { HUD_HAND_BACK, HUD_TAKE_BACK, type HudCommand, pageHud } from "./pageHud.ts";
import {
  type BrowserTab,
  call,
  listen,
  PageMessages,
  type ResponseDetails,
  WebExtension,
} from "./WebExtension.ts";
import {
  type AgentTab,
  type PairedEnvironment,
  type PendingApproval,
  type State,
  withUser,
  WorkerState,
} from "./WorkerState.ts";

type Response = Extract<ExternalBrowserWsClientMessage, { readonly type: "response" }>;

const DEFAULT_ACTION_TIMEOUT_MS = 15_000;
const POLL = Schedule.spaced("200 millis");
/** About two seconds: the badge is hidden from the user for as long as a covered click waits. */
const COVERED_RETRIES = 10;

const decodeInput =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (input: unknown) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError(() => executionFailure("The request's input is not valid.")),
    );

const inputs = {
  open: decodeInput(PreviewAutomationOpenInput),
  navigate: decodeInput(PreviewAutomationNavigateInput),
  snapshot: decodeInput(PreviewAutomationSnapshotInput),
  click: decodeInput(PreviewAutomationClickInput),
  hover: decodeInput(PreviewAutomationHoverInput),
  type: decodeInput(PreviewAutomationTypeInput),
  press: decodeInput(PreviewAutomationPressInput),
  scroll: decodeInput(PreviewAutomationScrollInput),
  select: decodeInput(PreviewAutomationSelectInput),
  evaluate: decodeInput(PreviewAutomationEvaluateInput),
  waitFor: decodeInput(PreviewAutomationWaitForInput),
  setColorScheme: decodeInput(PreviewAutomationSetColorSchemeInput),
  dialog: decodeInput(PreviewAutomationDialogInput),
  resize: decodeInput(PreviewAutomationResizeInput),
  handoff: decodeInput(PreviewAutomationHandoffInput),
};

const TAKEN_BACK = "The user took this tab back. Open a new tab if you still need one.";

const CLOSED = "The agent's tab was closed.";
// A request that waits for the user answers this long before it would time out.
const USER_ANSWER_MARGIN_MS = 3_000;

/** How long a request that times out after `timeoutMs` waits for the user. */
const userWaitMs = (timeoutMs: number) =>
  Math.max(Math.min(1_000, timeoutMs / 2), timeoutMs - USER_ANSWER_MARGIN_MS);

const withUserFailure = (reason: string) =>
  executionFailure(`The user has this tab, to: ${reason} Repeat the handoff to wait for them.`);

const notAllowed = (origin: string) => executionFailure(`The user did not allow ${origin}.`);

const decodeHudMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literals([HUD_TAKE_BACK, HUD_HAND_BACK]),
    nonce: Schema.String,
  }),
);

const ACTIVITIES: Partial<Record<PreviewAutomationOperation, string>> = {
  navigate: "Opening a page",
  snapshot: "Reading the page",
  click: "Clicking",
  hover: "Pointing",
  type: "Typing",
  press: "Pressing a key",
  scroll: "Scrolling",
  select: "Choosing an option",
  evaluate: "Running a script",
  waitFor: "Waiting for the page",
};

/** What the tab's badge says the agent is doing, with the name of what it clicks if it gave one. */
const activityOf = (request: PreviewAutomationRequest) => {
  const activity = ACTIVITIES[request.operation];
  const locator = (request.input as { readonly locator?: unknown } | null)?.locator;
  const name =
    request.operation === "click" && typeof locator === "string"
      ? /(?:\[name=|^text\s*=\s*)["']?([^"'\]]+)/.exec(locator)?.[1]
      : undefined;
  return name === undefined ? activity : `${activity} “${name.slice(0, 40)}”`;
};

/**
 * Input goes to what has the focus or the pointer, so in one tab it takes turns. So do the
 * operations that replace what an earlier one of them set.
 */
const TAKES_TURNS: ReadonlySet<PreviewAutomationOperation> = new Set([
  "click",
  "hover",
  "type",
  "press",
  "select",
  "scroll",
  "setColorScheme",
  "resize",
]);

const tabNotFound = (message: string) =>
  new AutomationFailure({ tag: "PreviewAutomationTabNotFoundError", message });

/** The element a request names, in the shape a page command carries it. */
const elementTarget = (input: ElementTarget): { readonly target?: ElementTarget } =>
  input.locator === undefined && input.selector === undefined
    ? {}
    : { target: { locator: input.locator, selector: input.selector } };

const isNotFound = (failure: AutomationFailure) =>
  typeof failure.detail === "object" && failure.detail !== null && "notFound" in failure.detail;

const isCovered = (failure: AutomationFailure) =>
  typeof failure.detail === "object" && failure.detail !== null && "covered" in failure.detail;

/**
 * Whether the user may hand `tab`, one of their own, to the environment's agents: a page an
 * agent of that environment could have opened itself, and not an agent's tab already.
 */
export const judgeHandOver = (
  state: State,
  environment: PairedEnvironment,
  tab: BrowserTab | undefined,
): PageVerdict => {
  const refused: PageVerdict = {
    allowed: false,
    reason: "Only a web page of your own can be handed over.",
  };
  if (tab?.id === undefined || !tab.url) return refused;
  if (state.tabs.some((known) => known.browserTabId === tab.id)) return refused;
  const verdict = judgePage(tab.url, {
    controlBaseUrls: state.environments.map((paired) => paired.httpBaseUrl),
    localNetwork: environment.localNetwork,
  });
  return verdict.allowed && verdict.origin === null ? refused : verdict;
};

const tabsOf = (state: State, environmentId: EnvironmentId, threadId: ThreadId | null) =>
  state.tabs.filter((tab) => tab.environmentId === environmentId && tab.threadId === threadId);

const withoutTab = (state: State, tabId: string): State => {
  const closed = state.tabs.find((tab) => tab.tabId === tabId);
  if (closed === undefined) return state;
  const tabs = state.tabs.filter((tab) => tab !== closed);
  const { environmentId, threadId } = closed;
  // A thread that has no tab left starts over: its answers do not outlive its tabs.
  const threadEnded =
    threadId !== null && tabsOf({ ...state, tabs }, environmentId, threadId).length === 0;
  const ofThread = (entry: { readonly environmentId: string; readonly threadId: string }) =>
    entry.environmentId === environmentId && entry.threadId === threadId;
  return {
    ...state,
    tabs,
    approvals: state.approvals.filter(
      // Another tab of the thread may wait for the same answer.
      (approval) => !(threadEnded && ofThread(approval)),
    ),
    allowances: threadEnded
      ? state.allowances.filter((allowance) => !ofThread(allowance))
      : state.allowances,
  };
};

/** Runs the environment's preview requests in tabs this extension opened for an agent. */
export class Automation extends Context.Service<
  Automation,
  {
    /** The answer to send back. It never fails: a refusal is an answer too. */
    readonly execute: (
      environmentId: EnvironmentId,
      request: PreviewAutomationRequest,
    ) => Effect.Effect<Response>;
    /**
     * Records the user's answer. An environment relays answers given in T3 Code, and may
     * answer only what its own agents asked: `environmentId` is the one whose socket sent it.
     * The popup is the user, and leaves it out.
     */
    readonly decide: (
      approvalId: string,
      decision: ExternalBrowserOriginDecision,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<void>;
    readonly focusTab: (tabId: string) => Effect.Effect<void>;
    readonly closeTab: (tabId: string) => Effect.Effect<void>;
    /** Ends the agent's control of a tab, which stays open as the user's own. */
    readonly takeBack: (tabId: string) => Effect.Effect<void>;
    /** Returns a tab the agent asked the user to act in, so the agent goes on. */
    readonly handBack: (tabId: string) => Effect.Effect<void>;
    /** Offers the window's active tab, one of the user's own, to the environment's agents. */
    readonly handOver: (environmentId: EnvironmentId) => Effect.Effect<void, AutomationFailure>;
    /** Closes every tab an environment's agents opened. */
    readonly closeEnvironment: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("@t3tools/browser-extension/background/Automation") {}

export const layer = Layer.effect(
  Automation,
  Effect.gen(function* () {
    const api = yield* WebExtension;
    const state = yield* WorkerState;
    const engine = yield* PageEngine;
    const random = yield* SecureRandom.SecureRandom;
    const pageMessages = yield* PageMessages;
    const scope = yield* Effect.scope;
    /** Requests waiting on an answer. An approval outlives them, so a retry finds the answer. */
    const waiting = new Map<
      string,
      { readonly answer: Deferred.Deferred<ExternalBrowserOriginDecision>; requests: number }
    >();
    /** Refusals no request was waiting for: the next one for that site hears it, once. */
    const unheardDenials = new Set<string>();
    const siteKey = (environmentId: EnvironmentId, threadId: ThreadId, origin: string) =>
      JSON.stringify([environmentId, threadId, origin]);

    // One set of rules names every protected tab, so each change rewrites the set, in turn.
    const rulesLock = yield* Semaphore.make(1);
    const setProtected = (browserTabId: number, wanted: boolean) =>
      rulesLock.withPermits(1)(
        call("declarativeNetRequest.updateSessionRules", async () => {
          const netRequest = api.declarativeNetRequest;
          if (netRequest === undefined) return false;
          const others = protectedTabIds(await netRequest.getSessionRules()).filter(
            (known) => known !== browserTabId,
          );
          const tabIds = wanted ? [...others, browserTabId] : others;
          await netRequest.updateSessionRules({
            removeRuleIds: PRIVATE_NETWORK_RULE_IDS,
            // A rule that names no tab is not one the browser takes.
            addRules:
              tabIds.length === 0
                ? []
                : privateNetworkRules(tabIds, networkResourceTypes(netRequest)),
          });
          return true;
        }),
      );

    // The rules read a request's address as text. Where a name leads is only known once the
    // response says which machine sent it, so each protected tab's page loads are watched.
    const answers = yield* Queue.unbounded<{
      readonly details: ResponseDetails;
      readonly isCurrent: () => boolean;
    }>();
    const watchers = new Map<number, (details: ResponseDetails) => void>();
    const watch = (browserTabId: number) =>
      Effect.sync(() => {
        const webRequest = api.webRequest;
        if (webRequest === undefined || watchers.has(browserTabId)) return;
        const isCurrent = () => watchers.get(browserTabId) === listener;
        const listener = (details: ResponseDetails) =>
          void Queue.offerUnsafe(answers, { details, isCurrent });
        watchers.set(browserTabId, listener);
        // Every kind of request: a page's own `fetch` reads a response as well as a frame does.
        webRequest.onResponseStarted.addListener(listener, {
          urls: ["<all_urls>"],
          tabId: browserTabId,
        });
      });
    const unwatch = (browserTabId: number) =>
      Effect.sync(() => {
        const listener = watchers.get(browserTabId);
        watchers.delete(browserTabId);
        if (listener !== undefined) api.webRequest?.onResponseStarted.removeListener(listener);
      });

    /** What each tab's agent is doing now, for its badge. */
    const activities = new Map<string, string>();
    /** Tabs the user took back, so their agent hears why they are gone. */
    const takenBack = new Set<string>();
    /** Requests waiting for the user to hand a tab back. */
    const handBacks = new Map<string, Deferred.Deferred<void>>();
    /** Ends what is still running in a tab once the user takes it back, or it closes. */
    const leaving = new Map<string, Deferred.Deferred<never, AutomationFailure>>();
    /** Ends what is still running in a tab once the agent hands it to the user. */
    const handingOff = new Map<string, Deferred.Deferred<never, AutomationFailure>>();
    const endingOf = (
      endings: Map<string, Deferred.Deferred<never, AutomationFailure>>,
      tabId: string,
    ) => {
      const known = endings.get(tabId) ?? Deferred.makeUnsafe<never, AutomationFailure>();
      endings.set(tabId, known);
      return known;
    };

    // A page that has loaded runs this at once, and only such a page has a badge. One still
    // loading would hold the call until it has, so nothing waits on it for long.
    const hud = (browserTabId: number, command: HudCommand) =>
      call("scripting.executeScript", () =>
        api.scripting.executeScript({
          target: { tabId: browserTabId },
          world: "ISOLATED",
          func: pageHud as (...args: Array<never>) => unknown,
          args: [command, HUD_TAKE_BACK, HUD_HAND_BACK],
        }),
      ).pipe(
        Effect.ignore,
        Effect.timeoutOrElse({ duration: "300 millis", orElse: () => Effect.void }),
      );

    // Untraced: drawn twice for every request. Never waited on, so no request is slower for it.
    const drawHud = Effect.fnUntraced(function* (tabId: string) {
      const current = yield* state.get;
      const tab = current.tabs.find((candidate) => candidate.tabId === tabId);
      const environment = current.environments.find(
        (paired) => paired.environmentId === tab?.environmentId,
      );
      if (tab === undefined || environment === undefined) return;
      const activity = activities.get(tabId);
      yield* hud(tab.browserTabId, {
        kind: "show",
        state: {
          owner: tab.threadId === null ? "unclaimed" : withUser(tab) ? "you" : "agent",
          environmentLabel: environment.label,
          ...(tab.handoff === undefined ? {} : { reason: tab.handoff.reason }),
          ...(activity === undefined ? {} : { activity }),
        },
        nonce: tab.hudNonce,
      }).pipe(Effect.forkIn(scope, { startImmediately: true }));
    });

    const turns = new Map<string, Semaphore.Semaphore>();
    const inTurn = <A, E>(tabId: string, effect: Effect.Effect<A, E>) => {
      const turn = turns.get(tabId) ?? Semaphore.makeUnsafe(1);
      turns.set(tabId, turn);
      return turn.withPermits(1)(effect);
    };

    /** Runs with the badge out of the picture and of the pointer's way: no agent meets it. */
    const unseen = <A, E>(browserTabId: number, effect: Effect.Effect<A, E>) =>
      hud(browserTabId, { kind: "hide", hidden: true }).pipe(
        Effect.andThen(effect),
        Effect.ensuring(hud(browserTabId, { kind: "hide", hidden: false })),
      );

    /** Runs a request in its tab for as long as the tab is the agent's, and says so there. */
    // Untraced: a step of a request that has its own span.
    const working = Effect.fnUntraced(function* <A>(
      { tabId, environmentId }: AgentTab,
      request: PreviewAutomationRequest,
      effect: Effect.Effect<A, AutomationFailure>,
    ) {
      const handedOff = Deferred.await(endingOf(handingOff, tabId));
      const left = Deferred.await(endingOf(leaving, tabId));
      // Checked here, with both waits in place: the request may have waited since it was let in,
      // and the tab gone, or gone to the user, meanwhile.
      const known = (yield* state.get).tabs.find((tab) => tab.tabId === tabId);
      if (known?.environmentId !== environmentId || known.threadId !== request.threadId) {
        leaving.delete(tabId);
        handingOff.delete(tabId);
        return yield* takenBack.has(tabId) ? executionFailure(TAKEN_BACK) : tabNotFound(CLOSED);
      }
      const held = Effect.raceFirst(
        request.operation === "handoff"
          ? effect
          : Effect.raceFirst(Effect.andThen(unlessWithUser(tabId), effect), handedOff),
        left,
      );
      const activity = activityOf(request);
      if (activity === undefined) return yield* held;
      activities.set(tabId, activity);
      yield* drawHud(tabId);
      return yield* held.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            activities.delete(tabId);
            return drawHud(tabId);
          }),
        ),
      );
    });

    const forget: (tabId: string, why?: string) => Effect.Effect<void> = Effect.fn(
      "Automation.forget",
    )(function* (tabId, why = CLOSED) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab === undefined) return;
      activities.delete(tabId);
      handBacks.delete(tabId);
      // First, so that a request that still finds the tab is one that hears it leave.
      yield* state.update((current) => withoutTab(current, tabId));
      const left = leaving.get(tabId);
      leaving.delete(tabId);
      handingOff.delete(tabId);
      turns.delete(tabId);
      // What still runs there, or waits for the user, hears why the tab is gone.
      if (left !== undefined) yield* Deferred.fail(left, executionFailure(why));
      yield* engine.release(tab.browserTabId);
      yield* unwatch(tab.browserTabId);
      // Left in place, they would block a tab of the user's own that got this one's id.
      yield* Effect.ignore(setProtected(tab.browserTabId, false));
    });

    const browserTab = (tab: AgentTab) =>
      call("tabs.get", () => api.tabs.get(tab.browserTabId)).pipe(
        Effect.catch(() =>
          forget(tab.tabId).pipe(Effect.andThen(Effect.fail(tabNotFound(CLOSED)))),
        ),
      );

    const patchTab = (browserTabId: number, patch: (tab: AgentTab) => AgentTab) =>
      state.update((current) =>
        current.tabs.some((tab) => tab.browserTabId === browserTabId)
          ? {
              ...current,
              tabs: current.tabs.map((tab) =>
                tab.browserTabId === browserTabId ? patch(tab) : tab,
              ),
            }
          : current,
      );

    // The request was sent and answered by the time this runs: all that is left to do is to
    // take the page away before an agent reads it, and to say why.
    yield* Stream.fromQueue(answers).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* ({ details, isCurrent }) {
          const { tabId: browserTabId, url, ip } = details;
          // Behind a proxy the address is the proxy's. One on this network could be leading
          // anywhere on it, so it counts as the page's own.
          if (ip == null || !isPrivateAddress(ip)) return;
          // The user may have taken the tab back since, or handed it over anew: that page is not
          // an agent's to lose.
          if (!isCurrent()) return;
          if (!(yield* state.get).tabs.some((tab) => tab.browserTabId === browserTabId)) return;
          yield* patchTab(browserTabId, (tab) => ({
            ...tab,
            stopped: `This tab was stopped: ${URL.canParse(url) ? new URL(url).host : "a page"} answered from ${ip}, an address on this browser's local network, which this environment may not reach. Close the tab and open another.`,
          }));
          yield* call("tabs.update", () => api.tabs.update(browserTabId, { url: BLANK_PAGE })).pipe(
            Effect.ignore,
          );
        }),
      ),
      Effect.forkScoped,
    );

    // Tabs the browser closed while the worker was stopped are found here, on waking. The
    // records are of this run of the browser only, so an id that exists is still that tab.
    yield* Effect.forEach(
      (yield* state.get).tabs,
      (tab) =>
        browserTab(tab).pipe(
          Effect.andThen(drawHud(tab.tabId)),
          // A tab the user handed over is left alone until a thread takes it.
          Effect.andThen(
            tab.threadId === null ? Effect.void : engine.prepare(tab.browserTabId, withUser(tab)),
          ),
          Effect.ignore,
        ),
      { discard: true },
    );
    // The rules outlive the worker and its listeners do not, so the tabs they name are
    // watched again. What such a tab loaded while the worker was stopped went unseen.
    const stillProtected = yield* call("declarativeNetRequest.getSessionRules", async () =>
      protectedTabIds((await api.declarativeNetRequest?.getSessionRules()) ?? []),
    ).pipe(Effect.orElseSucceed((): ReadonlyArray<number> => []));
    yield* Effect.forEach(
      (yield* state.get).tabs.filter((tab) => stillProtected.includes(tab.browserTabId)),
      (tab) => watch(tab.browserTabId),
      { discard: true },
    );
    yield* listen(api.tabs.onRemoved).pipe(
      Stream.runForEach(([browserTabId]) =>
        Effect.flatMap(state.get, (current) => {
          const tab = current.tabs.find((candidate) => candidate.browserTabId === browserTabId);
          return tab === undefined ? Effect.void : forget(tab.tabId);
        }),
      ),
      Effect.forkScoped,
    );
    yield* listen(api.tabs.onUpdated).pipe(
      Stream.runForEach(([browserTabId, change, tab]) =>
        change.url === undefined &&
        change.title === undefined &&
        change.status === undefined &&
        change.favIconUrl === undefined
          ? Effect.void
          : patchTab(browserTabId, (known) =>
              known.url === (tab.url ?? null) &&
              known.title === (tab.title ?? null) &&
              known.favicon === tab.favIconUrl
                ? known
                : {
                    ...known,
                    url: tab.url ?? null,
                    title: tab.title ?? null,
                    ...(tab.favIconUrl === undefined ? {} : { favicon: tab.favIconUrl }),
                  },
            ).pipe(
              Effect.andThen(change.status === undefined ? Effect.succeed(null) : state.get),
              Effect.flatMap((current) => {
                const loaded = current?.tabs.find((known) => known.browserTabId === browserTabId);
                if (loaded === undefined || loaded.threadId === null) {
                  return change.status === "complete" && loaded !== undefined
                    ? drawHud(loaded.tabId)
                    : Effect.void;
                }
                // Each document the tab holds starts without the badge, or the engine's hooks.
                // Not waited on: the page may still be loading.
                return engine
                  .prepare(browserTabId, withUser(loaded))
                  .pipe(
                    Effect.forkIn(scope, { startImmediately: true }),
                    Effect.andThen(
                      change.status === "complete" ? drawHud(loaded.tabId) : Effect.void,
                    ),
                  );
              }),
            ),
      ),
      Effect.forkScoped,
    );
    yield* listen(api.tabs.onActivated).pipe(
      Stream.runForEach(([{ tabId: browserTabId, windowId }]) =>
        state.update((current) => {
          const changed = (tab: AgentTab) =>
            tab.windowId === windowId && tab.active !== (tab.browserTabId === browserTabId);
          return current.tabs.some(changed)
            ? {
                ...current,
                tabs: current.tabs.map((tab) =>
                  changed(tab) ? { ...tab, active: !tab.active } : tab,
                ),
              }
            : current;
        }),
      ),
      Effect.forkScoped,
    );

    const focusTab = Effect.fn("Automation.focusTab")(
      function* (tabId: string) {
        const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
        if (tab === undefined) return;
        const shown = yield* call("tabs.update", () =>
          api.tabs.update(tab.browserTabId, { active: true }),
        );
        yield* call("windows.update", () => api.windows.update(shown.windowId, { focused: true }));
      },
      Effect.orElseSucceed(() => undefined),
    );

    const judge = (current: State, environment: PairedEnvironment, url: string) => {
      const verdict = judgePage(url, {
        controlBaseUrls: current.environments.map((paired) => paired.httpBaseUrl),
        localNetwork: environment.localNetwork,
      });
      return verdict.allowed
        ? Effect.succeed(verdict)
        : Effect.fail(executionFailure(verdict.reason));
    };

    /**
     * Waits for the user's answer unless this thread may already reach the page's site.
     * Returns that site, or `null` for a blank page.
     */
    const admit = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
      tabId: PreviewTabId,
      url: string,
    ) {
      const { environmentId } = environment;
      const { threadId } = request;
      const { origin } = yield* judge(yield* state.get, environment, url);
      if (origin === null || request.autoAllowOrigins === true) return origin;
      const candidate: PendingApproval = {
        approvalId: yield* random.uuidV4(),
        environmentId,
        threadId,
        tabId,
        origin,
        url,
        requestedAt: DateTime.formatIso(yield* DateTime.now),
      };
      const site = siteKey(environmentId, threadId, origin);
      const approval = yield* state.modify<PendingApproval | "denied" | undefined>((current) => {
        const allowed =
          current.environments
            .find((paired) => paired.environmentId === environmentId)
            ?.allowedOrigins.includes(origin) === true ||
          current.allowances.some(
            (allowance) =>
              allowance.environmentId === environmentId &&
              allowance.threadId === threadId &&
              allowance.origin === origin,
          );
        if (allowed) return [undefined, current] as const;
        if (unheardDenials.has(site)) return ["denied", current] as const;
        const asked = current.approvals.find(
          (pending) =>
            pending.environmentId === environmentId &&
            pending.threadId === threadId &&
            pending.origin === origin,
        );
        return asked === undefined
          ? ([candidate, { ...current, approvals: [...current.approvals, candidate] }] as const)
          : ([asked, current] as const);
      });
      if (approval === undefined) return origin;
      if (approval === "denied") {
        unheardDenials.delete(site);
        return yield* notAllowed(origin);
      }
      const { approvalId } = approval;
      const asked = waiting.get(approvalId) ?? {
        answer: yield* Deferred.make<ExternalBrowserOriginDecision>(),
        requests: 0,
      };
      waiting.set(approvalId, asked);
      asked.requests += 1;
      const decision = yield* Deferred.await(asked.answer).pipe(
        Effect.timeoutOrElse({
          duration: userWaitMs(request.timeoutMs),
          orElse: () =>
            Effect.fail(
              executionFailure(
                `Still waiting for the user to allow ${origin}, so nothing was done. They can answer in T3 Code or in the extension's popup. Repeat this call to keep waiting; an answer given in between counts.`,
              ),
            ),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            asked.requests -= 1;
            if (asked.requests === 0) waiting.delete(approvalId);
          }),
        ),
      );
      if (decision === "deny") return yield* notAllowed(origin);
      return origin;
    });

    const decide = Effect.fnUntraced(function* (
      approvalId: string,
      decision: ExternalBrowserOriginDecision,
      from?: EnvironmentId,
    ) {
      const decided = yield* state.modify((current) => {
        const approval = current.approvals.find(
          (pending) =>
            pending.approvalId === approvalId &&
            (from === undefined || pending.environmentId === from),
        );
        if (approval === undefined) return [undefined, current] as const;
        const { environmentId, threadId, origin } = approval;
        const next = {
          ...current,
          approvals: current.approvals.filter((pending) => pending !== approval),
          allowances:
            decision === "allow-thread"
              ? [...current.allowances, { environmentId, threadId, origin }]
              : current.allowances,
          environments:
            decision === "allow-always"
              ? current.environments.map((paired) =>
                  paired.environmentId === environmentId && !paired.allowedOrigins.includes(origin)
                    ? { ...paired, allowedOrigins: [...paired.allowedOrigins, origin] }
                    : paired,
                )
              : current.environments,
        };
        return [approval, next] as const;
      });
      if (decided === undefined) return;
      const asked = waiting.get(approvalId);
      waiting.delete(approvalId);
      if (asked !== undefined) yield* Deferred.succeed(asked.answer, decision);
      else if (decision === "deny") {
        unheardDenials.add(siteKey(decided.environmentId, decided.threadId, decided.origin));
      }
    });

    /** Sends a tab to `url`, and with `waitForLoad` returns once the page has loaded. */
    const loadPage = Effect.fnUntraced(function* (
      browserTabId: number,
      url: string,
      waitForLoad: boolean,
    ) {
      const addressOf = (tab: { readonly url?: string }) => tab.url || BLANK_PAGE;
      const before = yield* call("tabs.get", () => api.tabs.get(browserTabId)).pipe(
        Effect.map(addressOf),
        Effect.mapError(fromApiError),
      );
      const loaded = yield* Deferred.make<void>();
      let sawLoading = false;
      // A tab reports "complete" for the page it is leaving too, so only one that follows a
      // load, or shows another address, is this navigation's.
      const arrived = (tab: { readonly url?: string; readonly status?: string }) =>
        tab.status === "complete" && (sawLoading || before === url || addressOf(tab) !== before);
      // Listening before the load starts, so a page that loads at once is not missed.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (
            changedTabId: number,
            change: { status?: string },
            tab: { readonly url?: string; readonly status?: string },
          ) => {
            if (changedTabId !== browserTabId) return;
            if (change.status === "loading") sawLoading = true;
            if (change.status === "complete" && arrived(tab)) {
              Deferred.doneUnsafe(loaded, Effect.void);
            }
          };
          api.tabs.onUpdated.addListener(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => api.tabs.onUpdated.removeListener(listener)),
      );
      yield* call("tabs.update", () => api.tabs.update(browserTabId, { url })).pipe(
        Effect.mapError(fromApiError),
      );
      if (!waitForLoad) return;
      // A change within the same document, such as a new fragment, never reports a load.
      const alreadyThere = call("tabs.get", () => api.tabs.get(browserTabId)).pipe(
        Effect.map((tab) => !sawLoading && arrived(tab)),
        Effect.orElseSucceed(() => true),
        Effect.repeat({ schedule: Schedule.spaced("500 millis"), until: (settled) => settled }),
        Effect.delay("500 millis"),
      );
      yield* Effect.raceFirst(Deferred.await(loaded), alreadyThere);
    }, Effect.scoped);

    /** As `loadPage`, but a dialog of the page left or the one loaded ends the wait. */
    const load = (browserTabId: number, url: string, waitForLoad: boolean) =>
      engine.untilDialog(browserTabId, loadPage(browserTabId, url, waitForLoad));

    const statusOf = Effect.fnUntraced(function* (tab: AgentTab) {
      const live = yield* browserTab(tab);
      const current = yield* state.get;
      // The agent reads nothing of a tab the user has: a sign-in puts codes in its address.
      const isUsers = current.tabs.some((known) => known.tabId === tab.tabId && withUser(known));
      return {
        available: true,
        visible: live.active,
        tabId: tab.tabId,
        url: isUsers ? null : (live.url ?? null),
        title: isUsers ? null : (live.title ?? null),
        loading: live.status === "loading",
        dialog: isUsers ? null : Option.getOrNull(yield* engine.dialog(tab.browserTabId)),
        tabs: tabsOf(current, tab.environmentId, tab.threadId).map((other) => ({
          tabId: other.tabId,
          url: withUser(other) ? null : other.url,
          visible: other.active,
        })),
      };
    });

    const NO_TAB = {
      available: true,
      visible: false,
      tabId: null,
      url: null,
      title: null,
      loading: false,
    };

    /** The tab a request names, or the one its thread used last. */
    const findTab = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
    ) {
      const current = yield* state.get;
      if (request.tabId === undefined) {
        const own = tabsOf(current, environment.environmentId, request.threadId);
        return own.reduce<AgentTab | undefined>(
          (latest, tab) => (latest === undefined || tab.usedAtMs > latest.usedAtMs ? tab : latest),
          undefined,
        );
      }
      const tab = current.tabs.find((candidate) => candidate.tabId === request.tabId);
      if (takenBack.has(request.tabId)) return yield* executionFailure(TAKEN_BACK);
      if (tab === undefined || tab.environmentId !== environment.environmentId) {
        return yield* tabNotFound(`This browser has no tab ${request.tabId}.`);
      }
      // The first thread to name a tab the user handed over takes it, with the site it showed.
      const owner =
        tab.threadId ??
        (yield* state.modify((now) => {
          const offered = now.tabs.find((candidate) => candidate.tabId === tab.tabId);
          if (offered === undefined || offered.threadId !== null) {
            return [offered?.threadId ?? null, now] as const;
          }
          const { environmentId, handedOrigin: origin } = offered;
          const { threadId } = request;
          return [
            threadId,
            {
              ...now,
              tabs: now.tabs.map((known) => (known === offered ? { ...known, threadId } : known)),
              allowances:
                origin === undefined
                  ? now.allowances
                  : [...now.allowances, { environmentId, threadId, origin }],
            },
          ] as const;
        }));
      if (tab.threadId === null && owner === request.threadId) {
        yield* engine.adopt(tab.browserTabId);
        yield* drawHud(tab.tabId);
      }
      if (owner !== request.threadId) {
        return yield* new AutomationFailure({
          tag: "PreviewAutomationControlInterruptedError",
          message: "That tab belongs to another thread.",
          detail: "agentMismatch",
        });
      }
      return { ...tab, threadId: owner };
    });

    /** Fails for a tab that was stopped, however far a request had got with it. */
    const unlessStopped = Effect.fnUntraced(function* (tabId: string) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab?.stopped !== undefined) return yield* executionFailure(tab.stopped);
    });

    /** The request's tab, on a page its thread may act on. */
    const useTab = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
    ) {
      const tab = yield* findTab(environment, request);
      if (tab === undefined) {
        return yield* tabNotFound("This thread has no tab in this browser. Open one first.");
      }
      yield* unlessStopped(tab.tabId);
      yield* unlessWithUser(tab.tabId);
      const admitted = Effect.gen(function* () {
        // The page may have gone somewhere new on its own since the thread was last admitted.
        const live = yield* browserTab(tab);
        // A browser that will not say where the tab is gets no benefit of the doubt.
        if (live.url === undefined) return yield* executionFailure("The tab's address is unknown.");
        // An empty address is a tab that has loaded nothing yet.
        return yield* admit(environment, request, tab.tabId, live.url || BLANK_PAGE);
      });
      // Over all of it: the user is not asked about a tab that left meanwhile.
      const origin = yield* Effect.raceFirst(
        admitted,
        Deferred.await(endingOf(leaving, tab.tabId)),
      );
      // Saved only when the thread turns to another of its tabs, not on every action.
      const others = tabsOf(yield* state.get, tab.environmentId, tab.threadId);
      if (others.some((other) => other.usedAtMs > tab.usedAtMs)) {
        const now = yield* Clock.currentTimeMillis;
        yield* patchTab(tab.browserTabId, (known) => ({ ...known, usedAtMs: now }));
      }
      // The page can leave between that check and the action, so the action carries the site.
      const page: PageTarget = { tabId: tab.browserTabId, origin: origin ?? OPAQUE_ORIGIN };
      return { tab, page };
    });

    const navigate = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
      tab: AgentTab,
      rawUrl: string,
      waitForLoad: boolean,
    ) {
      yield* unlessStopped(tab.tabId);
      yield* unlessWithUser(tab.tabId);
      const { url } = yield* judge(yield* state.get, environment, rawUrl);
      yield* admit(environment, request, tab.tabId, url);
      yield* engine.adopt(tab.browserTabId);
      yield* load(tab.browserTabId, url, waitForLoad);
      // The page that answered may be one that stops the tab.
      yield* unlessStopped(tab.tabId);
    });

    /** Keeps the tab off this machine and its network, or fails. */
    const protect = Effect.fnUntraced(function* (browserTabId: number) {
      const ruled = yield* setProtected(browserTabId, true).pipe(Effect.mapError(fromApiError));
      if (!ruled) return yield* executionFailure(CANNOT_SERVE);
      yield* watch(browserTabId);
    });

    const open = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
    ) {
      const input = yield* inputs.open(request.input);
      const show = input.open ?? input.show ?? true;
      const existing =
        input.reuseExistingTab === false ? undefined : yield* findTab(environment, request);
      if (existing !== undefined) {
        if (input.url !== undefined) {
          yield* working(
            existing,
            request,
            navigate(environment, request, existing, input.url, true),
          );
        }
        if (show) yield* focusTab(existing.tabId);
        return existing;
      }
      const tabId = PreviewTabId.make(`ext:${(yield* random.uuidV4()).slice(0, 8)}`);
      const { url } = yield* judge(yield* state.get, environment, input.url ?? BLANK_PAGE);
      // Asked before the tab exists, so a refused site never opens one.
      yield* admit(environment, request, tabId, url);
      // Opened blank and tracked only once protected: a tab this thread can find again is
      // one whose rules are in place. Not interruptible, so a timeout cannot strand it between.
      const tab = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const created = yield* call("tabs.create", () =>
            api.tabs.create({ url: BLANK_PAGE, active: show }),
          ).pipe(Effect.mapError(fromApiError));
          const browserTabId = created.id;
          if (browserTabId === undefined) return yield* executionFailure("The tab has no id.");
          if (!environment.localNetwork) {
            yield* protect(browserTabId).pipe(
              Effect.tapError(() =>
                call("tabs.remove", () => api.tabs.remove(browserTabId)).pipe(Effect.ignore),
              ),
            );
          }
          const opened: AgentTab = {
            tabId,
            browserTabId,
            windowId: created.windowId,
            environmentId: environment.environmentId,
            threadId: request.threadId,
            handedOver: false,
            url: null,
            title: null,
            active: created.active,
            usedAtMs: yield* Clock.currentTimeMillis,
            hudNonce: yield* random.uuidV4(),
          };
          yield* state.update((current) => ({ ...current, tabs: [...current.tabs, opened] }));
          return opened;
        }),
      );
      const { browserTabId } = tab;
      // A new tab may still be committing its blank page, and a load sent before that races it.
      yield* call("tabs.get", () => api.tabs.get(browserTabId)).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("50 millis"),
          until: (created) => created.status !== "loading",
        }),
        Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.void }),
        Effect.ignore,
      );
      yield* working(
        tab,
        request,
        Effect.andThen(
          engine.adopt(browserTabId),
          url === BLANK_PAGE ? Effect.void : load(browserTabId, url, true),
        ),
      );
      yield* unlessStopped(tabId);
      return tab;
    });

    // Untraced: the last step of letting a tab go, under its caller's span.
    const release = Effect.fnUntraced(function* (tab: AgentTab) {
      yield* forget(tab.tabId, TAKEN_BACK);
      yield* hud(tab.browserTabId, { kind: "remove" });
    });

    const closeTab = Effect.fn("Automation.closeTab")(function* (tabId: string) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab === undefined) return;
      // A tab the user handed over is theirs to close: it is let go of and stays open.
      if (tab.handedOver) return yield* release(tab);
      yield* call("tabs.remove", () => api.tabs.remove(tab.browserTabId)).pipe(Effect.ignore);
      yield* forget(tabId);
    });

    const takeBack = Effect.fn("Automation.takeBack")(function* (tabId: string) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab === undefined) return;
      takenBack.add(tabId);
      yield* release(tab);
    });

    const handBack = Effect.fn("Automation.handBack")(function* (tabId: string) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab === undefined || !withUser(tab)) return;
      // Kept until the agent hears of it: its request may have ended while the user was busy.
      yield* patchTab(tab.browserTabId, (known) =>
        known.handoff === undefined
          ? known
          : { ...known, handoff: { ...known.handoff, returned: true } },
      );
      const waiting = handBacks.get(tabId);
      handBacks.delete(tabId);
      if (waiting !== undefined) yield* Deferred.succeed(waiting, undefined);
      yield* engine.prepare(tab.browserTabId, false);
      yield* drawHud(tabId);
    });

    const endHandoff = (tab: AgentTab) =>
      patchTab(tab.browserTabId, ({ handoff: _handoff, ...known }) => known);

    /** Fails while the user has the tab. An agent that acts again has heard they gave it back. */
    const unlessWithUser = Effect.fnUntraced(function* (tabId: string) {
      const tab = (yield* state.get).tabs.find((candidate) => candidate.tabId === tabId);
      if (tab?.handoff === undefined) return;
      if (!tab.handoff.returned) {
        return yield* withUserFailure(tab.handoff.reason);
      }
      yield* endHandoff(tab);
    });

    /** Gives the tab to the user and waits, for no longer than the request has, to get it back. */
    const handoff = Effect.fnUntraced(function* (tab: AgentTab, reason: string, timeoutMs: number) {
      const known = (yield* state.get).tabs.find((candidate) => candidate.tabId === tab.tabId);
      let resumed = known?.handoff?.returned === true;
      if (!resumed) {
        const waiting = handBacks.get(tab.tabId) ?? Deferred.makeUnsafe<void>();
        handBacks.set(tab.tabId, waiting);
        yield* patchTab(tab.browserTabId, (current) => ({
          ...current,
          handoff: { reason, returned: false },
        }));
        const running = handingOff.get(tab.tabId);
        handingOff.delete(tab.tabId);
        if (running !== undefined) yield* Deferred.fail(running, withUserFailure(reason));
        yield* engine.prepare(tab.browserTabId, true);
        yield* drawHud(tab.tabId);
        // Shown once: a user who went elsewhere meanwhile is not pulled back by each repeat.
        if (known?.handoff === undefined) yield* focusTab(tab.tabId);
        resumed = yield* Deferred.await(waiting).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: userWaitMs(timeoutMs),
            orElse: () => Effect.succeed(false),
          }),
        );
      }
      if (resumed) {
        yield* endHandoff(tab);
        yield* drawHud(tab.tabId);
      }
      const live = yield* browserTab(tab);
      return {
        resumed,
        tabId: tab.tabId,
        url: resumed ? (live.url ?? null) : null,
        title: resumed ? (live.title ?? null) : null,
        ...(resumed
          ? {}
          : {
              message:
                "The user has not handed the tab back yet. Repeat the handoff to keep waiting.",
            }),
      };
    });

    const handOver = Effect.fn("Automation.handOver")(function* (environmentId: EnvironmentId) {
      const current = yield* state.get;
      const environment = current.environments.find(
        (paired) => paired.environmentId === environmentId,
      );
      if (environment === undefined) return yield* executionFailure("Not paired.");
      if (!canServe(environment, api)) return yield* executionFailure(CANNOT_SERVE);
      const [active] = yield* call("tabs.query", () =>
        api.tabs.query({ active: true, lastFocusedWindow: true }),
      ).pipe(Effect.mapError(fromApiError));
      const verdict = judgeHandOver(current, environment, active);
      const browserTabId = active?.id;
      if (!verdict.allowed) return yield* executionFailure(verdict.reason);
      if (active === undefined || browserTabId === undefined || verdict.origin === null) return;
      if (!environment.localNetwork) yield* protect(browserTabId);
      const tabId = PreviewTabId.make(`ext:${(yield* random.uuidV4()).slice(0, 8)}`);
      const handed: AgentTab = {
        tabId,
        browserTabId,
        windowId: active.windowId,
        environmentId,
        threadId: null,
        handedOver: true,
        handedOrigin: verdict.origin,
        url: active.url ?? null,
        title: active.title ?? null,
        ...(active.favIconUrl === undefined ? {} : { favicon: active.favIconUrl }),
        active: active.active,
        usedAtMs: yield* Clock.currentTimeMillis,
        hudNonce: yield* random.uuidV4(),
      };
      yield* state.update((now) =>
        now.tabs.some((known) => known.browserTabId === browserTabId)
          ? now
          : { ...now, tabs: [...now.tabs, handed] },
      );
      yield* drawHud(tabId);
    });

    // Only the badge this worker drew in that very tab knows the tab's nonce, and the browser
    // names the tab a message came from, so no page can take a tab back or name another's.
    yield* listen(pageMessages).pipe(
      Stream.runForEach(([message, sender]) => {
        const asked = decodeHudMessage(message);
        if (sender.id !== api.runtime.id || Option.isNone(asked)) return Effect.void;
        return Effect.flatMap(state.get, (current) => {
          const tab = current.tabs.find(
            (candidate) =>
              candidate.browserTabId === sender.tab?.id && candidate.hudNonce === asked.value.nonce,
          );
          if (tab === undefined) return Effect.void;
          return asked.value.type === HUD_TAKE_BACK ? takeBack(tab.tabId) : handBack(tab.tabId);
        });
      }),
      Effect.forkScoped,
    );

    /** An element's centre, waiting as a person would for a page that is still drawing it. */
    const locate = (page: PageTarget, target: ElementTarget, timeoutMs: number | undefined) =>
      engine.run(page, { kind: "locate", target }).pipe(
        Effect.retry({ schedule: POLL, while: isNotFound }),
        Effect.timeoutOrElse({
          duration: timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new AutomationFailure({
                tag: "PreviewAutomationTimeoutError",
                message: "No such element appeared in time.",
              }),
            ),
        }),
        Effect.map((found) => ({ x: found.x ?? 0, y: found.y ?? 0 })),
      );

    const point = (
      page: PageTarget,
      input: ElementTarget & {
        readonly x?: number | undefined;
        readonly y?: number | undefined;
        readonly timeoutMs?: number | undefined;
      },
    ) =>
      input.x !== undefined && input.y !== undefined
        ? Effect.succeed({ x: input.x, y: input.y })
        : locate(page, input, input.timeoutMs);

    /** Points at the element or coordinates, once a click there would reach the element. */
    const pointAt = Effect.fnUntraced(function* (
      page: PageTarget,
      input: Parameters<typeof point>[1],
      action: Omit<Parameters<typeof engine.pointer>[1], "x" | "y">,
    ) {
      const at = yield* point(page, input);
      const aim =
        input.x !== undefined && input.y !== undefined
          ? Effect.succeed(at)
          : engine
              .run(page, {
                kind: "locate",
                target: elementTarget(input).target ?? {},
                reachable: true,
              })
              .pipe(
                // A loading overlay may be about to go.
                Effect.retry({
                  schedule: POLL,
                  while: isCovered,
                  times: COVERED_RETRIES,
                }),
                Effect.map((found) => ({ x: found.x ?? at.x, y: found.y ?? at.y })),
              );
      yield* unseen(
        page.tabId,
        Effect.flatMap(aim, (target) => engine.pointer(page, { ...action, ...target })),
      );
    });

    const act = Effect.fnUntraced(function* (
      request: PreviewAutomationRequest,
      tab: AgentTab,
      page: PageTarget,
    ): Effect.fn.Return<{ readonly result: unknown; readonly url?: string }, AutomationFailure> {
      // Untraced: the last step of a request that has its own span.
      const acted = Effect.fnUntraced(function* (tab: AgentTab, result: object = {}) {
        const live = yield* browserTab(tab);
        return { result, ...(live.url === undefined ? {} : { url: live.url }) };
      });
      const { browserTabId } = tab;
      switch (request.operation) {
        case "snapshot": {
          const input = yield* inputs.snapshot(request.input);
          const read = yield* engine.run(page, { kind: "snapshot" });
          const wantsPixels = input.pixelsRequired !== false || input.fullScreenshot === true;
          const size = { width: read.width, height: read.height };
          const diagnostics = yield* engine.diagnostics(page);
          const live = yield* browserTab(tab);
          return {
            result: {
              url: read.url,
              title: read.title,
              loading: live.status === "loading",
              visibleText: read.visibleText ?? "",
              accessibilityTree: read.accessibilityTree ?? "",
              ...diagnostics,
              actionTimeline: [],
              // A capture that cannot be taken, as in a browser that captures only what its
              // window shows, leaves the picture out; what was read of the page still answers.
              screenshot: wantsPixels
                ? yield* unseen(browserTabId, engine.screenshot(page, read)).pipe(
                    Effect.orElseSucceed((): { width: number; height: number } => size),
                  )
                : size,
            },
          };
        }
        case "click": {
          const input = yield* inputs.click(request.input);
          yield* pointAt(page, input, {
            action: "click",
            button: input.button ?? "left",
            clickCount: input.clickCount ?? 1,
          });
          return yield* acted(tab);
        }
        case "hover": {
          const input = yield* inputs.hover(request.input);
          yield* pointAt(page, input, { action: "hover", button: "left", clickCount: 0 });
          return yield* acted(tab);
        }
        case "type": {
          const input = yield* inputs.type(request.input);
          const { target } = elementTarget(input);
          if (target !== undefined) yield* locate(page, target, input.timeoutMs);
          yield* engine
            .run(page, {
              kind: "focus",
              ...elementTarget(input),
              clear: input.clear === true,
            })
            .pipe(
              Effect.mapError((failure) =>
                failure.tag === "PreviewAutomationTargetNotEditableError"
                  ? new AutomationFailure({
                      ...failure,
                      detail: {
                        selectorKind:
                          input.locator !== undefined
                            ? "locator"
                            : input.selector !== undefined
                              ? "selector"
                              : "focused-element",
                        selectorLength: (input.locator ?? input.selector ?? "").length,
                      },
                    })
                  : failure,
              ),
            );
          if (input.text !== "") yield* engine.insertText(page, input.text);
          return yield* acted(tab);
        }
        case "press": {
          const input = yield* inputs.press(request.input);
          // Hidden, the badge's button takes no focus, so no key the agent sends can press it.
          yield* unseen(browserTabId, engine.press(page, input.key, input.modifiers ?? []));
          return yield* acted(tab);
        }
        case "scroll": {
          const input = yield* inputs.scroll(request.input);
          const scrolled = yield* engine.run(page, {
            kind: "scroll",
            ...elementTarget(input),
            deltaX: input.deltaX ?? 0,
            deltaY: input.deltaY ?? 0,
          });
          // Where the scroll ended, so the agent can tell it moved the page.
          return yield* acted(tab, scrolled.scroll ?? {});
        }
        case "resize": {
          const input = yield* inputs.resize(request.input);
          const setting = resolvePreviewViewport(input);
          yield* engine.resize(browserTabId, setting);
          const measured = yield* engine.run(page, { kind: "measure" }).pipe(Effect.option);
          return {
            result: {
              tabId: tab.tabId,
              setting,
              ...Option.match(measured, {
                onNone: () => ({}),
                onSome: ({ width, height }) => ({ viewport: { width, height } }),
              }),
            },
          };
        }
        case "select": {
          const input = yield* inputs.select(request.input);
          const target = { locator: input.locator, selector: input.selector };
          yield* locate(page, target, input.timeoutMs);
          const chosen = yield* engine.run(page, {
            kind: "select",
            target,
            values: input.values,
          });
          return yield* acted(tab, { selected: chosen.selected ?? [] });
        }
        case "evaluate": {
          const input = yield* inputs.evaluate(request.input);
          // The value is the page's own, so the tab's address is not added to it.
          return {
            result: yield* engine.evaluate(page, input.expression, input.awaitPromise !== false),
          };
        }
        case "waitFor": {
          const input = yield* inputs.waitFor(request.input);
          yield* engine
            .run(page, {
              kind: "waitFor",
              ...elementTarget(input),
              ...(input.text === undefined ? {} : { text: input.text }),
              ...(input.urlIncludes === undefined ? {} : { urlIncludes: input.urlIncludes }),
            })
            .pipe(
              // A page that is navigating cannot answer; it is asked again.
              Effect.map((answer) => answer.matched === true),
              Effect.catchIf(
                (failure) => failure.tag === "PreviewAutomationExecutionError" && !isMoved(failure),
                () => Effect.succeed(false),
              ),
              Effect.repeat({ schedule: POLL, until: (matched) => matched }),
              Effect.timeoutOrElse({
                duration: input.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
                orElse: () =>
                  Effect.fail(
                    new AutomationFailure({
                      tag: "PreviewAutomationTimeoutError",
                      message: "The page did not reach that state in time.",
                    }),
                  ),
              }),
            );
          return yield* acted(tab);
        }
        case "setColorScheme": {
          const input = yield* inputs.setColorScheme(request.input);
          yield* engine.setColorScheme(browserTabId, input.colorScheme);
          return { result: { tabId: tab.tabId, colorScheme: input.colorScheme } };
        }
        case "dialog": {
          const input = yield* inputs.dialog(request.input);
          yield* engine.answerDialog(browserTabId, input.accept, input.promptText);
          return { result: yield* statusOf(tab) };
        }
        default:
          return yield* executionFailure(`This browser cannot ${request.operation}.`);
      }
    });

    const run = Effect.fnUntraced(function* (
      environment: PairedEnvironment,
      request: PreviewAutomationRequest,
    ): Effect.fn.Return<{ readonly result: unknown; readonly url?: string }, AutomationFailure> {
      if (!engine.operations.includes(request.operation)) {
        return yield* executionFailure(`This browser cannot ${request.operation}.`);
      }
      switch (request.operation) {
        case "status": {
          const tab = yield* findTab(environment, request);
          return { result: tab === undefined ? NO_TAB : yield* statusOf(tab) };
        }
        case "open":
          return { result: yield* statusOf(yield* open(environment, request)) };
        case "navigate": {
          const input = yield* inputs.navigate(request.input);
          const tab = yield* findTab(environment, request);
          if (tab === undefined) return yield* tabNotFound("This thread has no tab to navigate.");
          if (input.url === undefined) {
            return yield* executionFailure("This browser opens an address, not a port elsewhere.");
          }
          yield* working(
            tab,
            request,
            navigate(environment, request, tab, input.url, input.readiness !== "none"),
          );
          return { result: yield* statusOf(tab) };
        }
        case "close": {
          const tab = yield* findTab(environment, request);
          if (tab === undefined) return { result: {} };
          // A stopped tab shows a blank page, so nothing of the user's is lost with it.
          if (tab.stopped === undefined) yield* unlessWithUser(tab.tabId);
          yield* closeTab(tab.tabId);
          return { result: {} };
        }
        case "handoff": {
          const input = yield* inputs.handoff(request.input);
          const tab = yield* findTab(environment, request);
          if (tab === undefined) return yield* tabNotFound("This thread has no tab to hand over.");
          yield* unlessStopped(tab.tabId);
          return {
            result: yield* working(tab, request, handoff(tab, input.reason, request.timeoutMs)),
          };
        }
        default:
      }

      const { tab, page } = yield* useTab(environment, request);
      const acting = act(request, tab, page);
      const outcome = yield* working(
        tab,
        request,
        TAKES_TURNS.has(request.operation) ? inTurn(tab.tabId, acting) : acting,
      );
      // What was read may be of a page that stopped the tab while this ran.
      yield* unlessStopped(tab.tabId);
      return outcome;
    });

    const execute = Effect.fn("Automation.execute")(
      function* (environmentId: EnvironmentId, request: PreviewAutomationRequest) {
        const environment = (yield* state.get).environments.find(
          (paired) => paired.environmentId === environmentId,
        );
        if (environment === undefined) return yield* executionFailure("Not paired.");
        if (!canServe(environment, api)) return yield* executionFailure(CANNOT_SERVE);
        return yield* run(environment, request);
      },
      (ran, _environmentId, request) =>
        ran.pipe(
          Effect.timeoutOrElse({
            duration: request.timeoutMs,
            orElse: () =>
              Effect.fail(
                new AutomationFailure({
                  tag: "PreviewAutomationTimeoutError",
                  message: `${request.operation} did not finish in time.`,
                  detail: { timeoutMs: request.timeoutMs },
                }),
              ),
          }),
          Effect.catchDefect((defect) => Effect.fail(executionFailure(String(defect)))),
          Effect.match({
            onSuccess: ({ result, url }): Response => ({
              type: "response",
              requestId: request.requestId,
              ok: true,
              result,
              ...(url === undefined ? {} : { url }),
            }),
            onFailure: (failure): Response => ({
              type: "response",
              requestId: request.requestId,
              ok: false,
              error: {
                _tag: failure.tag,
                message: failure.message,
                ...(failure.detail === undefined ? {} : { detail: failure.detail }),
              },
            }),
          }),
        ),
    );

    return Automation.of({
      execute,
      decide,
      focusTab,
      closeTab,
      takeBack,
      handBack,
      handOver,
      closeEnvironment: Effect.fn("Automation.closeEnvironment")(function* (environmentId) {
        const { tabs } = yield* state.get;
        yield* Effect.forEach(
          tabs.filter((tab) => tab.environmentId === environmentId),
          (tab) => closeTab(tab.tabId),
          { discard: true },
        );
      }),
    });
  }),
);
