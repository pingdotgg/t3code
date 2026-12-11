import { EnvironmentId, PreviewTabId, ThreadId } from "@t3tools/contracts";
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

// The browser stops the worker whenever it is idle, so everything that must outlive a stop is
// in `Saved`, written to extension storage on each change and read back when the worker wakes.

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
  /** The environment runs on this machine, so its `localhost` is the browser's. */
  loopbackShared: Schema.Boolean,
  /** Sites the user answered "always allow" for. */
  allowedOrigins: Schema.Array(Schema.String),
});
export type PairedEnvironment = typeof PairedEnvironment.Type;

export const AgentTab = Schema.Struct({
  tabId: PreviewTabId,
  /** The browser's id for the tab, which lasts until the browser restarts. */
  browserTabId: Schema.Int,
  windowId: Schema.Int,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  usedAtMs: Schema.Number,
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

const Saved = Schema.Struct({
  environments: Schema.Array(PairedEnvironment),
  tabs: Schema.Array(AgentTab),
  approvals: Schema.Array(PendingApproval),
  allowances: Schema.Array(ThreadAllowance),
});
type Saved = typeof Saved.Type;

export interface State extends Saved {
  readonly connections: Readonly<Record<string, PopupConnection>>;
}

const EMPTY: Saved = { environments: [], tabs: [], approvals: [], allowances: [] };
const SAVED_KEY = "state";
const CLIENT_ID_KEY = "client-id";

export const toPopupSnapshot = (state: State): PopupSnapshot => ({
  environments: state.environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    enabled: environment.enabled,
    connection: environment.revoked
      ? "revoked"
      : (state.connections[environment.environmentId] ?? "offline"),
    tabs: tabSummaries(state, environment.environmentId),
    pendingApprovals: approvalSummaries(state, environment.environmentId),
  })),
});

export const tabSummaries = (state: State, environmentId: EnvironmentId) =>
  state.tabs
    .filter((tab) => tab.environmentId === environmentId)
    .map(({ tabId, threadId, url, title, active }) => ({
      tabId,
      threadId,
      url,
      title,
      active,
      visible: active,
    }));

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

export const layer = Layer.effect(
  WorkerState,
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore;
    const saved = KeyValueStore.toSchemaStore(store, Saved);
    const random = yield* SecureRandom.SecureRandom;

    // Storage that cannot be read starts the extension over rather than stopping it.
    const restored = yield* saved.get(SAVED_KEY).pipe(
      Effect.map(Option.getOrElse(() => EMPTY)),
      Effect.catch((cause) =>
        Effect.as(Effect.logWarning("saved state could not be read", { cause }), EMPTY),
      ),
    );
    const storedClientId = yield* store
      .get(CLIENT_ID_KEY)
      .pipe(Effect.orElseSucceed(() => undefined));
    const clientId = storedClientId ?? `ext-${yield* random.uuidV4()}`;
    if (storedClientId === undefined) {
      yield* store.set(CLIENT_ID_KEY, clientId).pipe(Effect.ignore);
    }

    const ref = yield* SubscriptionRef.make<State>({ ...restored, connections: {} });

    yield* SubscriptionRef.changes(ref).pipe(
      Stream.map(({ connections: _connections, ...rest }): Saved => rest),
      Stream.changesWith(
        (left, right) =>
          left.environments === right.environments &&
          left.tabs === right.tabs &&
          left.approvals === right.approvals &&
          left.allowances === right.allowances,
      ),
      Stream.drop(1),
      Stream.runForEach((next) =>
        saved
          .set(SAVED_KEY, next)
          .pipe(Effect.catch((cause) => Effect.logWarning("state could not be saved", { cause }))),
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
  }),
);
