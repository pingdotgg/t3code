import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { InboxError, type InboxDoneInput, type InboxListResult } from "@t3tools/contracts/inbox";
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
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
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

const projects = ManagedProjectFolders.layer.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(GitWorkflow.layerGitOnly),
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provide(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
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
  index = 1,
) {
  const events = yield* Queue.unbounded<InboxListResult>();
  const reader = yield* service.watch({ ...input, page: index }).pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { events, reader };
});

it.effect(
  "a GitHub pause survives refreshes and remounts without blocking another credential",
  () => {
    let calls = 0;
    let active = identity;
    const retryAt = 30 * 60_000;
    const layer = serviceLayer({
      getCredentialFingerprint: () => Effect.succeed(active.credentialFingerprint),
      getIdentity: () => Effect.succeed(active),
      list: () =>
        Effect.suspend(() => {
          calls++;
          return calls === 2
            ? Effect.fail(new InboxError({ reason: "rate-limited", retryAt }))
            : Effect.succeed(page);
        }),
      done: () => Effect.void,
    });
    return Effect.gen(function* () {
      const service = yield* SourceControlInbox.SourceControlInbox;
      const first = yield* subscribe(service);
      const initial = yield* Queue.take(first.events);
      yield* TestClock.adjust("75 seconds");
      const limited = yield* Queue.take(first.events);
      assert.deepEqual(limited, { ...initial, stale: "rate-limited", retryAt });
      yield* Fiber.interrupt(first.reader);
      assert.deepEqual(yield* service.list(input), limited);
      const otherPage = yield* Effect.flip(service.list({ ...input, page: 2, ownIssues: true }));
      assert.equal(otherPage.retryAt, retryAt);
      assert.equal(calls, 2);
      active = { ...identity, credentialFingerprint: "alternative" };
      assert.isUndefined((yield* service.list({ ...input, ownIssues: true })).stale);
      active = identity;
      const restarted = yield* subscribe(service);
      assert.deepEqual(yield* Queue.take(restarted.events), limited);
      yield* TestClock.adjust(retryAt - 75_000 - 1);
      assert.equal(calls, 3);
      yield* TestClock.adjust(1);
      assert.equal(calls, 4);
      const recovered = yield* Queue.take(restarted.events);
      assert.isUndefined(recovered.stale);
      assert.isUndefined(recovered.retryAt);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(SqlitePersistence.layerMemory))));
  },
);

it.effect("a pause on author lookups leaves notifications on the normal schedule", () => {
  let calls = 0;
  const layer = serviceLayer({
    getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
    getIdentity: () => Effect.succeed(identity),
    list: () =>
      Effect.sync(() => {
        calls++;
        return { ...page, partial: { authors: "rate-limited" as const }, retryAt: 600_000 };
      }),
    done: () => Effect.void,
  });
  return Effect.gen(function* () {
    const service = yield* SourceControlInbox.SourceControlInbox;
    const newest = yield* subscribe(service);
    assert.equal((yield* Queue.take(newest.events)).retryAt, 600_000);
    yield* TestClock.adjust("150 seconds");
    assert.equal(calls, 3);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(SqlitePersistence.layerMemory))));
});

it.effect("the newest page keeps polling while older pages refresh less often", () => {
  const calls: number[] = [];
  const layer = serviceLayer({
    getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
    getIdentity: () => Effect.succeed(identity),
    list: ({ page: index }) =>
      Effect.sync(() => {
        calls.push(index ?? 1);
        return { ...page, hasMore: index === 1 };
      }),
    done: () => Effect.void,
  });
  return Effect.gen(function* () {
    const service = yield* SourceControlInbox.SourceControlInbox;
    const newest = yield* subscribe(service);
    yield* Queue.take(newest.events);
    const older = yield* subscribe(service, 2);
    yield* Queue.take(older.events);
    assert.deepEqual(calls, [1, 2]);
    yield* TestClock.adjust("225 seconds");
    assert.deepEqual(calls, [1, 2, 1, 1, 1]);
    yield* TestClock.adjust("105 seconds");
    assert.equal(calls.filter((index) => index === 2).length, 2);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(SqlitePersistence.layerMemory))));
});

it.effect("one scheduled read serves both clients until the final reader leaves", () => {
  let polls = 0;
  const layer = serviceLayer({
    getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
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
        getCredentialFingerprint: () => Effect.succeed(active.credentialFingerprint),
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
      getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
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
      for (const client of [a, b]) {
        const pending = yield* Queue.take(client.events);
        assert.equal(pending.outbox?.[0]?.threadId, action.threadId);
        assert.deepEqual(pending.entries, []);
      }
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
      for (const client of [a, b]) {
        const current = (yield* Queue.take(client.events)).entries[0];
        assert.equal(current?.updatedAt, updatedAt);
        assert.equal(current?.doneAt, action.updatedAt);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "offline identity recovery reuses only the current credential's pages and retries the watch",
  () => {
    let failure: InboxError["reason"] | undefined;
    let fingerprint = identity.credentialFingerprint;
    let reads = 0;
    const layer = () =>
      serviceLayer({
        getCredentialFingerprint: () => Effect.succeed(fingerprint),
        getIdentity: () =>
          failure ? Effect.fail(new InboxError({ reason: failure })) : Effect.succeed(identity),
        list: ({ page: index }) =>
          Effect.sync(() => {
            reads++;
            return { ...page, hasMore: index !== 2, entries: index === 2 ? [issue] : [] };
          }),
        done: () => Effect.die("A legacy Done requires live verification"),
      });
    const second = { ...input, page: 2 };
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* SourceControlInbox.SourceControlInbox;
        yield* service.list(input);
        yield* service.list(second);
      }).pipe(Effect.provide(layer()));
      failure = "failed";
      yield* Effect.gen(function* () {
        const service = yield* SourceControlInbox.SourceControlInbox;
        const stale = yield* service.list(second);
        assert.equal(stale.stale, "failed");
        assert.deepEqual(stale.entries, [issue]);
        const legacy = { threadId: issue.threadId, expectedAccountId: identity.accountId };
        assert.equal((yield* Effect.flip(service.done(legacy))).reason, "failed");
        fingerprint = "replacement";
        assert.equal((yield* Effect.flip(service.list(second))).reason, "failed");
        fingerprint = identity.credentialFingerprint;
        failure = "rate-limited";
        const watcher = yield* subscribe(service);
        const first = yield* Queue.take(watcher.events);
        assert.equal(first.stale, "rate-limited");
        assert.equal(first.retryAt, 75_000);
        assert.isTrue(first.hasMore);
        assert.equal(reads, 2);
        failure = undefined;
        yield* TestClock.adjust("75 seconds");
        assert.isUndefined((yield* Queue.take(watcher.events)).stale);
        assert.equal(reads, 3);
        assert.equal(
          (yield* Effect.flip(service.done({ ...legacy, updatedAt: "" }))).reason,
          "failed",
        );
        failure = "denied";
        assert.equal((yield* Effect.flip(service.list(second))).reason, "denied");
        failure = "failed";
        assert.equal((yield* Effect.flip(service.list(second))).reason, "failed");
      }).pipe(Effect.provide(layer()));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "generic Done survives restart, tracks each thread, and restores its prior receipt on discard",
  () => {
    let offline = false;
    const notification = { ...issue, type: "notification", number: 0 } as const;
    const other = { ...notification, threadId: "126" };
    let updatedAt: string = issue.updatedAt;
    const layer = () =>
      serviceLayer({
        getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
        getIdentity: () =>
          offline ? Effect.fail(new InboxError({ reason: "failed" })) : Effect.succeed(identity),
        list: () => Effect.succeed({ ...page, entries: [{ ...notification, updatedAt }, other] }),
        done: () => (offline ? Effect.fail(new InboxError({ reason: "failed" })) : Effect.void),
      });
    const action = {
      threadId: notification.threadId,
      repository: notification.repository,
      number: 0,
      updatedAt,
      expectedAccountId: identity.accountId,
    };
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* SourceControlInbox.SourceControlInbox;
        yield* service.done(action);
        yield* TestClock.adjust(0);
        const cleared = yield* service.list(input);
        assert.deepEqual(cleared.outbox, []);
        assert.deepEqual(cleared.entries, [other]);
        updatedAt = "2026-06-01T12:13:00Z";
        const fresh = yield* service.list(input);
        assert.equal(fresh.entries[0]?.doneAt, action.updatedAt);
        offline = true;
        yield* service.done({ ...action, updatedAt });
        yield* TestClock.adjust("1 second");
        const pending = yield* service.list(input);
        assert.equal(pending.outbox?.[0]?.reason, "failed");
        assert.deepEqual(pending.entries, [other]);
      }).pipe(Effect.provide(layer()));
      yield* Effect.gen(function* () {
        const service = yield* SourceControlInbox.SourceControlInbox;
        const a = yield* subscribe(service);
        const b = yield* subscribe(service);
        for (const client of [a, b])
          assert.deepEqual((yield* Queue.take(client.events)).entries, [other]);
        yield* service.outbox({ ...action, updatedAt, action: "discard" });
        for (const client of [a, b]) {
          const restored = yield* Queue.take(client.events);
          assert.deepEqual(restored.entries, [
            { ...notification, updatedAt, doneAt: action.updatedAt },
            other,
          ]);
          assert.deepEqual(restored.outbox, []);
        }
      }).pipe(Effect.provide(layer()));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("an explicit open creates a scratch project only for the active account", () =>
  Effect.gen(function* () {
    const service = yield* SourceControlInbox.SourceControlInbox;
    assert.isNull((yield* service.list(input)).projectId);
    assert.equal(
      (yield* Effect.flip(service.open({ expectedAccountId: "other" }))).reason,
      "account-changed",
    );
    assert.isNull((yield* service.list(input)).projectId);
    const projectId = yield* service.open({ expectedAccountId: identity.accountId });
    assert.equal((yield* service.list(input)).projectId, projectId);
    assert.equal(yield* service.open({ expectedAccountId: identity.accountId }), projectId);
  }).pipe(
    Effect.provide(
      serviceLayer({
        getCredentialFingerprint: () => Effect.succeed(identity.credentialFingerprint),
        getIdentity: () => Effect.succeed(identity),
        list: () => Effect.succeed(page),
        done: () => Effect.void,
      }).pipe(Layer.provide(SqlitePersistence.layerMemory)),
    ),
  ),
);
