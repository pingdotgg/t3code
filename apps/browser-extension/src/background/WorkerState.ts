import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import {
  type PopupConnection,
  PopupOriginApproval,
  type PopupSnapshot,
} from "../shared/PopupRpc.ts";
import * as Storage from "./Storage.ts";

// The browser stops the worker whenever it is idle, so everything that must outlive a stop is
// written to extension storage on each change and read back when the worker wakes.

export const PairedEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  accessToken: Schema.String,
  expiresAtMs: Schema.Number,
  enabled: Schema.Boolean,
  /** The environment ended the session. Only pairing again clears it. */
  revoked: Schema.Boolean,
  /**
   * The user lets this environment's agents reach the browser's machine and its network. On
   * from the start only when paired through a loopback address, where the environment looks
   * to be on this machine; the popup shows it, since a forwarded port looks the same.
   */
  localNetwork: Schema.Boolean,
  /** Sites the user answered "always allow" for. */
  allowedOrigins: Schema.Array(Schema.String),
});
export type PairedEnvironment = typeof PairedEnvironment.Type;

export const AgentTab = Schema.Struct({
  tabId: PreviewTabId,
  /** The browser's id for the tab, which another tab may get once the browser restarts. */
  browserTabId: Schema.Int,
  windowId: Schema.Int,
  environmentId: EnvironmentId,
  /** `null` while a tab the user handed over waits for a thread to take it. */
  threadId: Schema.NullOr(ThreadId),
  /** The user's own tab, handed to an agent: letting go of it never closes it. */
  handedOver: Schema.Boolean,
  /** The site the tab showed when it was handed over, which its thread may use unasked. */
  handedOrigin: Schema.optionalKey(Schema.String),
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  /** The page's icon as the browser reports it, for the popup only. */
  favicon: Schema.optionalKey(Schema.String),
  active: Schema.Boolean,
  usedAtMs: Schema.Number,
  /** Known to the badge drawn in this tab, so only it can ask to take the tab back. */
  hudNonce: Schema.String,
  /**
   * The agent asked the user to act in the tab, and does nothing there meanwhile. `returned`
   * once the user handed it back, until the agent hears of it.
   */
  handoff: Schema.optionalKey(Schema.Struct({ reason: Schema.String, returned: Schema.Boolean })),
  /** Why the tab was stopped for good. Its thread closes it and opens another. */
  stopped: Schema.optionalKey(Schema.String),
});
export type AgentTab = typeof AgentTab.Type;

export const PendingApproval = Schema.Struct({
  ...PopupOriginApproval.fields,
  environmentId: EnvironmentId,
});
export type PendingApproval = typeof PendingApproval.Type;

const ThreadAllowance = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  origin: Schema.String,
});

/** Kept for as long as the extension is installed. */
const Paired = Schema.Struct({
  environments: Schema.Array(PairedEnvironment),
  removedEnvironments: Schema.optionalKey(Schema.Array(EnvironmentId)),
});

/** Kept for one run of the browser: tabs, and the answers that end with them. */
const Agents = Schema.Struct({
  tabs: Schema.Array(AgentTab),
  approvals: Schema.Array(PendingApproval),
  allowances: Schema.Array(ThreadAllowance),
});
type Agents = typeof Agents.Type;

export interface PairingOffer {
  readonly origin: string;
  readonly tabId: number;
  /** The link the tab was opened with, or null to ask the page for one once the user accepts. */
  readonly link: string | null;
}

/**
 * Whether the user must agree before this extension looks at a page or pairs. The Chrome Web Store
 * requires it of an extension that handles what pages hold.
 */
export const AsksConsent = Context.Reference<boolean>(
  "@t3tools/browser-extension/background/WorkerState/AsksConsent",
  { defaultValue: () => typeof __T3_STORE_BUILD__ === "boolean" && __T3_STORE_BUILD__ },
);

export interface State extends Agents {
  /** Always true in a build that does not ask. */
  readonly agreed: boolean;
  readonly environments: ReadonlyArray<PairedEnvironment>;
  /**
   * Environments on this computer that the user removed. Their pages would pair again on their
   * own, so they are remembered by id, which a new port keeps, until the user pairs them.
   */
  readonly removedEnvironments: ReadonlyArray<EnvironmentId>;
  /** The name the user gave this browser, which agents know it by. */
  readonly browserName: string | null;
  /** T3 Code pages on another machine that offered to pair, waiting for the user's answer. */
  readonly pairingOffers: ReadonlyArray<PairingOffer>;
  /** Origins the user said "not now" to, for this run of the browser. */
  readonly dismissedOrigins: ReadonlyArray<string>;
  readonly connections: Readonly<Record<string, PopupConnection>>;
}

const NO_AGENTS: Agents = { tabs: [], approvals: [], allowances: [] };
const PAIRED_KEY = "state";
const AGENTS_KEY = "agents";
const CLIENT_ID_KEY = "client-id";
const BROWSER_NAME_KEY = "browser-name";
const AGREED_KEY = "agreed";
const DISMISSED_ORIGINS_KEY = "dismissed-origins";
const DismissedOrigins = Schema.Array(Schema.String);

export const toPopupSnapshot = (
  state: State,
  serves: (environment: PairedEnvironment) => boolean,
  /** Whether the tab the user is looking at can be handed to this environment's agents. */
  canHandOver: (environment: PairedEnvironment) => boolean = () => false,
): PopupSnapshot => ({
  ...(state.agreed ? {} : { asksConsent: true }),
  browserName: state.browserName,
  pairingOffers: state.pairingOffers.map(({ origin }) => ({ origin })),
  environments: state.environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    enabled: environment.enabled,
    localNetwork: environment.localNetwork,
    allowedOrigins: environment.allowedOrigins,
    connection: environment.revoked
      ? "revoked"
      : serves(environment)
        ? (state.connections[environment.environmentId] ?? "offline")
        : "unsupported",
    canHandOver:
      environment.enabled &&
      state.connections[environment.environmentId] === "connected" &&
      canHandOver(environment),
    tabs: tabSummaries(state, environment.environmentId).map((summary) => {
      const favicon = state.tabs.find((tab) => tab.tabId === summary.tabId)?.favicon;
      return favicon === undefined ? summary : { ...summary, favicon };
    }),
    pendingApprovals: approvalSummaries(state, environment.environmentId),
  })),
});

export const tabSummaries = (state: State, environmentId: EnvironmentId) =>
  state.tabs
    .filter((tab) => tab.environmentId === environmentId)
    .map(({ tabId, threadId, handedOver, url, title, active, handoff }) => ({
      tabId,
      threadId,
      handedOver,
      url,
      title,
      active,
      visible: active,
      ...(handoff === undefined || handoff.returned
        ? {}
        : { controller: "you" as const, handoffReason: handoff.reason }),
    }));

/** Whether the agent is waiting for the user to act in the tab. */
export const withUser = (tab: Pick<AgentTab, "handoff">) =>
  tab.handoff !== undefined && !tab.handoff.returned;

export const approvalSummaries = (state: State, environmentId: EnvironmentId) =>
  state.approvals
    .filter((approval) => approval.environmentId === environmentId)
    .map(({ environmentId: _environmentId, ...approval }) => approval);

export class WorkerState extends Context.Service<
  WorkerState,
  {
    /** Names this browser to every environment, and stays the same for the extension's life. */
    readonly clientId: string;
    readonly get: Effect.Effect<State>;
    readonly changes: Stream.Stream<State>;
    readonly update: (change: (state: State) => State) => Effect.Effect<void>;
    readonly modify: <A>(change: (state: State) => readonly [A, State]) => Effect.Effect<A>;
  }
>()("@t3tools/browser-extension/background/WorkerState") {}

const make = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore;
  const paired = KeyValueStore.toSchemaStore(store, Paired);
  const session = yield* Storage.SessionStore;
  const agents = KeyValueStore.toSchemaStore(session, Agents);
  const dismissed = KeyValueStore.toSchemaStore(session, DismissedOrigins);
  const random = yield* SecureRandom.SecureRandom;

  const agreed =
    !(yield* AsksConsent) ||
    (yield* store.get(AGREED_KEY).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;

  // Storage that cannot be read starts the extension over rather than stopping it.
  const nothingPaired: typeof Paired.Type = { environments: [] };
  const { environments, removedEnvironments = [] } = yield* paired.get(PAIRED_KEY).pipe(
    Effect.map(Option.getOrElse(() => nothingPaired)),
    Effect.catch((cause) =>
      Effect.as(
        Effect.logWarning("paired environments could not be read", { cause }),
        nothingPaired,
      ),
    ),
  );
  const dismissedOrigins = yield* dismissed.get(DISMISSED_ORIGINS_KEY).pipe(
    Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
    Effect.catch((cause) =>
      Effect.as(Effect.logWarning("dismissed offers could not be read", { cause }), []),
    ),
  );
  const restored = yield* agents.get(AGENTS_KEY).pipe(
    Effect.map(Option.getOrElse(() => NO_AGENTS)),
    Effect.catch((cause) =>
      Effect.as(Effect.logWarning("agent tabs could not be read", { cause }), NO_AGENTS),
    ),
  );
  const storedClientId = yield* store
    .get(CLIENT_ID_KEY)
    .pipe(Effect.orElseSucceed(() => undefined));
  const clientId = storedClientId ?? `ext-${yield* random.uuidV4()}`;
  if (storedClientId === undefined) {
    yield* store.set(CLIENT_ID_KEY, clientId).pipe(Effect.ignore);
  }

  const browserName = yield* store
    .get(BROWSER_NAME_KEY)
    .pipe(Effect.orElseSucceed(() => undefined));

  const ref = yield* SubscriptionRef.make<State>({
    // Without the agreement nothing paired counts, or it would connect before the user is asked.
    ...(agreed ? { ...restored, environments } : { ...NO_AGENTS, environments: [] }),
    agreed,
    removedEnvironments,
    browserName: browserName ?? null,
    pairingOffers: [],
    dismissedOrigins,
    connections: {},
  });

  yield* SubscriptionRef.changes(ref).pipe(
    Stream.map((current) => current.agreed),
    Stream.changes,
    Stream.drop(1),
    Stream.runForEach(() =>
      store
        .set(AGREED_KEY, "1")
        .pipe(
          Effect.catch((cause) => Effect.logWarning("the agreement could not be saved", { cause })),
        ),
    ),
    Effect.forkScoped,
  );
  yield* SubscriptionRef.changes(ref).pipe(
    Stream.map((current) => current.browserName),
    Stream.changes,
    Stream.drop(1),
    Stream.runForEach((next) =>
      (next === null ? store.remove(BROWSER_NAME_KEY) : store.set(BROWSER_NAME_KEY, next)).pipe(
        Effect.catch((cause) => Effect.logWarning("browser name could not be saved", { cause })),
      ),
    ),
    Effect.forkScoped,
  );

  yield* SubscriptionRef.changes(ref).pipe(
    Stream.map(({ environments, removedEnvironments }) => ({
      environments,
      removedEnvironments,
    })),
    Stream.changesWith(
      (left, right) =>
        left.environments === right.environments &&
        left.removedEnvironments === right.removedEnvironments,
    ),
    Stream.drop(1),
    Stream.runForEach((next) =>
      paired
        .set(PAIRED_KEY, next)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("paired environments could not be saved", { cause }),
          ),
        ),
    ),
    Effect.forkScoped,
  );
  yield* SubscriptionRef.changes(ref).pipe(
    Stream.map((current) => current.dismissedOrigins),
    Stream.changes,
    Stream.drop(1),
    Stream.runForEach((next) =>
      dismissed
        .set(DISMISSED_ORIGINS_KEY, next)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("dismissed offers could not be saved", { cause }),
          ),
        ),
    ),
    Effect.forkScoped,
  );
  yield* SubscriptionRef.changes(ref).pipe(
    Stream.map(({ tabs, approvals, allowances }): Agents => ({ tabs, approvals, allowances })),
    Stream.changesWith(
      (left, right) =>
        left.tabs === right.tabs &&
        left.approvals === right.approvals &&
        left.allowances === right.allowances,
    ),
    Stream.drop(1),
    Stream.runForEach((next) =>
      agents
        .set(AGENTS_KEY, next)
        .pipe(
          Effect.catch((cause) => Effect.logWarning("agent tabs could not be saved", { cause })),
        ),
    ),
    Effect.forkScoped,
  );

  return WorkerState.of({
    clientId,
    get: SubscriptionRef.get(ref),
    changes: SubscriptionRef.changes(ref),
    // Untraced: both are called for every tab event and every request.
    update: Effect.fnUntraced(function* (change) {
      yield* SubscriptionRef.update(ref, change);
    }),
    modify: Effect.fnUntraced(function* (change) {
      return yield* SubscriptionRef.modify(ref, change);
    }),
  });
});

export const layer = Layer.effect(WorkerState, make);
