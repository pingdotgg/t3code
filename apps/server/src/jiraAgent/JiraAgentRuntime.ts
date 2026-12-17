/**
 * Assembles the Jira agent in one layer. Its reactors start once the policy allows it and the
 * agent is switched on with an account, or has an active session or a queued comment to finish.
 */
import * as JiraApiModule from "@t3tools/issue-tracker-jira/server/JiraApi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as IssueTrackerHostLive from "../issue/IssueTrackerHostLive.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as JiraAgentHost from "./JiraAgentHost.ts";
import * as JiraAgentMirror from "./JiraAgentMirror.ts";
import * as JiraAgentOutbox from "./JiraAgentOutbox.ts";
import * as JiraAgentPoller from "./JiraAgentPoller.ts";
import { policyBlock } from "./JiraAgentPolicy.ts";
import * as JiraAgentService from "./JiraAgentService.ts";
import * as JiraAgentSessions from "./JiraAgentSessions.ts";
import * as JiraAgentSiteLimiter from "./JiraAgentSiteLimiter.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import * as JiraAgentWebhook from "./JiraAgentWebhook.ts";

/** A poller that stops on its own while the agent still has work is not restarted in a busy loop. */
const RESTART_DELAY = "5 seconds";

const hooks = Layer.effect(
  JiraAgentPoller.JiraAgentPollerHooks,
  Effect.gen(function* () {
    const store = yield* JiraAgentStore.JiraAgentStore;
    const host = yield* JiraAgentHost.JiraAgentHost;
    const sessions = yield* JiraAgentSessions.JiraAgentSessions;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    return JiraAgentPoller.JiraAgentPollerHooks.of({
      onEvents: sessions.handle,
      pipelineNames: host.listPipelines.pipe(
        Effect.map((pipelines) => pipelines.map((pipeline) => pipeline.name)),
        Effect.orElseSucceed(() => []),
      ),
      allowed: Effect.map(store.isEnabled, (enabled) => enabled && policyBlock(policy) === null),
      issueGone: Effect.fn("JiraAgentPoller.JiraAgentPollerHooks.issueGone")((sessionId: string) =>
        sessions.stopSession(sessionId, { comment: false }),
      ),
    });
  }),
);

const startReactors = Effect.gen(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const store = yield* JiraAgentStore.JiraAgentStore;
  const outbox = yield* JiraAgentOutbox.JiraAgentOutbox;
  const mirror = yield* JiraAgentMirror.JiraAgentMirror;
  const poller = yield* JiraAgentPoller.JiraAgentPoller;
  const service = yield* JiraAgentService.JiraAgentService;
  const publicAccess = yield* PublicAccess.PublicAccess;
  const scope = yield* Effect.scope;
  let mirrorStarted = false;

  const wanted = Effect.gen(function* () {
    if (policyBlock(policy) !== null) return false;
    if ((yield* store.isEnabled) && (yield* store.listAccounts).length > 0) return true;
    return (yield* store.hasActiveSessions) || (yield* store.hasPendingOutbox);
  });

  // Once started the mirror keeps running: stopping it could cut off an ended session's last edit.
  const ensureMirror = Effect.gen(function* () {
    if (mirrorStarted || !(yield* wanted)) return;
    mirrorStarted = true;
    yield* outbox.start;
    yield* mirror.start.pipe(Scope.provide(scope));
  });

  // Subscribed before the first check, so a switch-on in between is not missed.
  const changes = yield* store.subscribeChanges;
  const sessionChanges = yield* store.subscribeSessionChanges;
  const nextChange = Stream.merge(
    Stream.fromSubscription(changes),
    Stream.fromSubscription(sessionChanges),
  ).pipe(Stream.take(1), Stream.runDrain);

  const supervise = Effect.forever(
    Effect.gen(function* () {
      yield* ensureMirror;
      if (yield* poller.shouldRun) {
        yield* poller.run;
        if (yield* poller.shouldRun) yield* Effect.sleep(RESTART_DELAY);
        return;
      }
      yield* nextChange;
    }),
  );
  yield* supervise.pipe(
    Effect.catchCause((cause) => Effect.logWarning("Jira agent supervisor stopped", { cause })),
    Effect.forkIn(scope),
  );

  // A changed public address updates the webhook J4 registered; a pasted one only shows a notice.
  yield* publicAccess.changes.pipe(
    Stream.runForEach(() => service.syncWebhooks),
    Effect.catchCause((cause) => Effect.logWarning("Jira webhook sync stopped", { cause })),
    Effect.forkIn(scope),
  );
});

export const layer = Layer.effectDiscard(startReactors).pipe(
  Layer.provideMerge(JiraAgentService.layer),
  Layer.provideMerge(JiraAgentWebhook.layer),
  Layer.provideMerge(JiraAgentMirror.layer),
  Layer.provideMerge(JiraAgentPoller.layer),
  Layer.provideMerge(hooks),
  Layer.provideMerge(JiraAgentSessions.layer),
  Layer.provideMerge(JiraAgentHost.layer),
  Layer.provideMerge(JiraAgentOutbox.layer),
  Layer.provideMerge(JiraAgentSiteLimiter.layer),
  Layer.provideMerge(JiraApiModule.layer.pipe(Layer.provide(IssueTrackerHostLive.layer))),
  Layer.provideMerge(JiraAgentStore.layer),
  Layer.provide(IssueTrackerBindings.layer),
);
