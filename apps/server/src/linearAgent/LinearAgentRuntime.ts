/**
 * Assembles the Linear agent in one layer. Its reactors start once the policy allows it and there
 * is an install, an active session or a queued activity; not on the master switch, so work
 * already started finishes while it is off.
 */
import * as LinearAgentApiModule from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as LinearAgentAttach from "./LinearAgentAttach.ts";
import * as LinearAgentHost from "./LinearAgentHost.ts";
import * as LinearAgentIngress from "./LinearAgentIngress.ts";
import * as LinearAgentMirror from "./LinearAgentMirror.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentRemoteHost from "./LinearAgentRemoteHost.ts";
import * as LinearAgentService from "./LinearAgentService.ts";
import * as LinearAgentSessions from "./LinearAgentSessions.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";

const startReactors = Effect.gen(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const store = yield* LinearAgentStore.LinearAgentStore;
  const outbox = yield* LinearAgentOutbox.LinearAgentOutbox;
  const mirror = yield* LinearAgentMirror.LinearAgentMirror;
  const attach = yield* LinearAgentAttach.LinearAgentAttach;
  const ingress = yield* LinearAgentIngress.LinearAgentIngress;
  const scope = yield* Effect.scope;
  let started = false;

  const wanted = Effect.gen(function* () {
    if (LinearAgentService.policyBlock(policy) !== null) return false;
    if ((yield* store.listInstalls).length > 0) return true;
    if ((yield* store.listSessions({ activeOnly: true, limit: 1 })).length > 0) return true;
    return (yield* store.nextOutboxAttemptAt) !== null;
  });
  const startOnce = Effect.gen(function* () {
    if (started || !(yield* wanted)) return started;
    started = true;
    yield* outbox.start;
    yield* mirror.start.pipe(Scope.provide(scope));
    yield* attach.start.pipe(Scope.provide(scope));
    yield* ingress.resume;
    return true;
  });

  // Subscribed before the first check, so a switch-on in between is not missed.
  const subscription = yield* store.subscribeChanges;
  const sessionSubscription = yield* store.subscribeSessionChanges;
  if (yield* startOnce) return;
  yield* Stream.merge(
    Stream.fromSubscription(subscription),
    Stream.fromSubscription(sessionSubscription),
  ).pipe(
    Stream.mapEffect(() => startOnce),
    Stream.takeUntil((done) => done),
    Stream.runDrain,
    Effect.forkIn(scope),
  );
});

export const layer = Layer.effectDiscard(startReactors).pipe(
  Layer.provideMerge(LinearAgentService.layer),
  Layer.provideMerge(LinearAgentAttach.layer),
  Layer.provideMerge(LinearAgentMirror.layer),
  Layer.provideMerge(LinearAgentIngress.layer.pipe(Layer.provideMerge(LinearAgentSessions.layer))),
  Layer.provideMerge(LinearAgentRemoteHost.layer),
  Layer.provideMerge(LinearAgentHost.layer),
  Layer.provideMerge(LinearAgentOutbox.layer),
  Layer.provideMerge(LinearAgentOAuth.layer),
  Layer.provideMerge(LinearAgentApiModule.layer),
  Layer.provideMerge(LinearAgentStore.layer),
  Layer.provide(IssueTrackerBindings.layer),
);
