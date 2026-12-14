import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { InboxError, type InboxDoneInput, type InboxListResult } from "@t3tools/contracts";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import * as SourceControlInbox from "./SourceControlInbox.ts";

const input = { ownIssues: false, ownPullRequests: true };
const identity = { accountId: "42", viewer: "sam", credentialFingerprint: "primary" };
const issue = {
  type: "issue",
  number: 7,
  repository: "Example/app",
  title: "Persist review state",
  author: "alex",
  reason: "mention",
  threadId: "125",
  updatedAt: "2026-06-01T12:00:00Z",
  url: "https://github.com/Example/app/issues/7",
} as const;
const page = {
  accountId: identity.accountId,
  viewer: identity.viewer,
  entries: [issue],
  hasMore: false,
  pollAfterSeconds: 75,
};

const projects = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(ProjectEnrichmentService.layer),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer),
  Layer.provide(T3ProjectFileLoader.layer),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "github-inbox-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function serviceLayer(inbox: NonNullable<SourceControlDriverInstance["inbox"]>) {
  return SourceControlInbox.layer.pipe(
    Layer.provide(
      Layer.succeed(
        BuiltInDrivers.SourceControlDrivers,
        BuiltInDrivers.fromInstances([{ ...fakeSourceControlDriverInstance("github"), inbox }]),
      ),
    ),
    Layer.provide(projects),
  );
}

const subscribe = Effect.fn("test.subscribe")(function* (
  service: SourceControlInbox.SourceControlInbox["Service"],
) {
  const events = yield* Queue.unbounded<InboxListResult>();
  const reader = yield* service.watch(input).pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { events, reader };
});

it.effect("one scheduled read serves both clients until the final reader leaves", () => {
  let polls = 0;
  const layer = serviceLayer({
    getIdentity: () => Effect.succeed(identity),
    list: () =>
      Effect.sync(() => {
        polls++;
        return { ...page, pollAfterSeconds: polls === 1 ? 75 : 120 };
      }),
    done: () => Effect.void,
  });
  return Effect.gen(function* () {
    const service = yield* SourceControlInbox.SourceControlInbox;
    const a = yield* subscribe(service);
    const b = yield* subscribe(service);
    const initial = yield* Queue.take(a.events);
    assert.deepEqual(yield* Queue.take(b.events), initial);
    assert.equal(polls, 1);
    yield* TestClock.adjust("74 seconds");
    assert.equal(polls, 1);
    yield* TestClock.adjust("1 second");
    assert.equal(polls, 2);
    assert.equal((yield* Queue.take(a.events)).pollAfterSeconds, 120);
    assert.equal((yield* Queue.take(b.events)).pollAfterSeconds, 120);
    yield* Fiber.interrupt(a.reader);
    yield* TestClock.adjust("119 seconds");
    assert.equal(polls, 2);
    yield* TestClock.adjust("1 second");
    assert.equal(polls, 3);
    yield* Fiber.interrupt(b.reader);
    yield* TestClock.adjust("10 minutes");
    assert.equal(polls, 3);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(SqlitePersistence.layerMemory))));
});

it.effect(
  "a restart serves persisted data only for the verified account and original filters",
  () => {
    let active = identity;
    let offline = false;
    const layer = () =>
      serviceLayer({
        getIdentity: () => Effect.succeed(active),
        list: () =>
          offline ? Effect.fail(new InboxError({ reason: "failed" })) : Effect.succeed(page),
        done: () => Effect.void,
      });
    return Effect.gen(function* () {
      const original = yield* SourceControlInbox.SourceControlInbox.pipe(
        Effect.flatMap((service) => service.list(input)),
        Effect.provide(layer()),
      );
      offline = true;
      yield* TestClock.adjust("1 hour");
      yield* Effect.gen(function* () {
        const restarted = yield* SourceControlInbox.SourceControlInbox;
        const stale = yield* restarted.list(input);
        assert.deepEqual(stale, { ...original, stale: "failed" });
        assert.equal(
          (yield* Effect.flip(restarted.list({ ...input, ownIssues: true }))).reason,
          "failed",
        );
        active = { ...identity, credentialFingerprint: "restricted" };
        assert.equal((yield* Effect.flip(restarted.list(input))).reason, "failed");
        const subscription = yield* subscribe(restarted);
        const initial = yield* Queue.take(subscription.events);
        assert.equal(initial.stale, "failed");
        assert.deepEqual(initial.entries, []);
        offline = false;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual((yield* Queue.take(subscription.events)).entries, [issue]);
        yield* Fiber.interrupt(subscription.reader);
        offline = true;
        active = { ...identity, accountId: "77", viewer: "other" };
        assert.equal((yield* Effect.flip(restarted.list(input))).reason, "failed");
        offline = false;
        assert.equal((yield* Effect.flip(restarted.list(input))).reason, "account-changed");
      }).pipe(Effect.provide(layer()));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("Done updates both watches before the next poll and permits newer activity", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const deliveries: InboxDoneInput[] = [];
    let polls = 0;
    let updatedAt: string = issue.updatedAt;
    const layer = serviceLayer({
      getIdentity: () => Effect.succeed(identity),
      list: () =>
        Effect.sync(() => {
          polls++;
          return { ...page, entries: [{ ...issue, updatedAt }] };
        }),
      done: (action) => {
        deliveries.push(action);
        return Deferred.await(release);
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlInbox.SourceControlInbox;
      const a = yield* subscribe(service);
      const b = yield* subscribe(service);
      for (const client of [a, b])
        assert.deepEqual((yield* Queue.take(client.events)).entries, [issue]);
      const action = {
        expectedAccountId: identity.accountId,
        threadId: issue.threadId,
        repository: issue.repository,
        number: issue.number,
        updatedAt,
      };
      yield* service.done(action);
      for (const client of [a, b])
        assert.equal((yield* Queue.take(client.events)).outbox?.[0]?.threadId, action.threadId);
      yield* Deferred.succeed(release, undefined);
      for (const client of [a, b]) {
        const cleared = yield* Queue.take(client.events);
        assert.deepEqual(cleared.entries, []);
        assert.deepEqual(cleared.outbox, []);
      }
      assert.deepEqual(deliveries, [action]);
      assert.equal(polls, 1);
      updatedAt = "2026-06-01T12:12:00Z";
      yield* TestClock.adjust("75 seconds");
      assert.equal(polls, 2);
      for (const client of [a, b])
        assert.equal((yield* Queue.take(client.events)).entries[0]?.updatedAt, updatedAt);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
