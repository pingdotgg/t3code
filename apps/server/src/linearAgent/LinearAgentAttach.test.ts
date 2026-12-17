import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  activities,
  createdEvent,
  makeLayers,
  makeState,
  seedOrganization,
  type FakeState,
} from "../../testkit/LinearAgentFakes.ts";
import * as LinearAgentAttach from "./LinearAgentAttach.ts";
import type { HostIssueLink } from "./LinearAgentHost.ts";
import * as LinearAgentIngress from "./LinearAgentIngress.ts";
import * as LinearAgentSessions from "./LinearAgentSessions.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";

const THREAD = "thread-9" as ThreadId;
const LINKED_AT = "2026-06-01T00:00:00.000Z";

const link = (over: Partial<HostIssueLink> = {}): HostIssueLink => ({
  tracker: "linear",
  key: "ENG-1",
  url: "https://linear.app/org-1/issue/ENG-1",
  title: "Fix the login bug",
  source: "manual",
  linkedAt: LINKED_AT,
  ...over,
});

const run = <A, E>(
  state: FakeState,
  body: (services: {
    attach: LinearAgentAttach.LinearAgentAttach["Service"];
    sink: LinearAgentIngress.LinearAgentEventSink["Service"];
    store: LinearAgentStore["Service"];
  }) => Effect.Effect<A, E, LinearAgentStore>,
) => {
  const { base } = makeLayers(state);
  const layer = LinearAgentAttach.layer.pipe(
    Layer.provideMerge(LinearAgentSessions.layer),
    Layer.provideMerge(base),
  );
  return Effect.gen(function* () {
    const attach = yield* LinearAgentAttach.LinearAgentAttach;
    const sink = yield* LinearAgentIngress.LinearAgentEventSink;
    const store = yield* LinearAgentStore;
    return yield* body({ attach, sink, store });
  }).pipe(Effect.provide(layer));
};

const calls = (state: FakeState, name: string) =>
  state.calls.filter((call) => call.name === name).map((call) => call.input);

/** The thread has a link and a session is not yet there. */
const withLinkedThread = (state: FakeState, ...links: HostIssueLink[]) => {
  state.links.set(THREAD, links.length === 0 ? [link()] : links);
};

const openingThoughts = (state: FakeState) =>
  activities(state).map((a) => String(a.content["body"] ?? a.content["type"]));

it.effect(
  "attaches a thread: one session with its id, no launch, state and delegate updated",
  () => {
    const state = makeState();
    withLinkedThread(state);
    return run(state, ({ attach, store }) =>
      Effect.gen(function* () {
        yield* seedOrganization("org-1");
        const first = yield* attach.mirrorThread({ threadId: THREAD });
        assert.isFalse(first.alreadyMirrored);
        assert.strictEqual(first.session.threadId, THREAD);

        const row = yield* store.getSession("session-attached");
        assert.deepInclude(row, { threadId: THREAD, kind: "thread", origin: "attached" });
        assert.isTrue(yield* store.isMirrored("session-attached", "linked"));
        assert.strictEqual(calls(state, "host.launchChat").length, 0);
        assert.deepStrictEqual(openingThoughts(state), ["Mirroring the J4 Code thread on ENG-1…"]);
        assert.deepStrictEqual((calls(state, "api.updateIssue")[0] as { input: unknown }).input, {
          stateId: "state-doing",
          delegateId: "app-org-1",
        });

        // A second call returns the session it made.
        const second = yield* attach.mirrorThread({ threadId: THREAD });
        assert.isTrue(second.alreadyMirrored);
        assert.strictEqual(second.session.sessionId, "session-attached");
        assert.strictEqual(calls(state, "api.createSessionOnIssue").length, 1);
      }),
    );
  },
);

it.effect("makes the same single session when the created webhook beats the answer", () => {
  const state = makeState();
  withLinkedThread(state);
  return run(state, ({ attach, sink, store }) =>
    Effect.gen(function* () {
      yield* seedOrganization("org-1");
      state.duringCreateSession = (sessionId) =>
        sink.handle(createdEvent({ sessionId, comment: "" }));
      const result = yield* attach.mirrorThread({ threadId: THREAD });

      assert.strictEqual(result.session.sessionId, "session-attached");
      const rows = yield* store.listSessions({});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]?.threadId, THREAD);
      assert.strictEqual(calls(state, "host.launchChat").length, 0);
      assert.deepStrictEqual(openingThoughts(state), ["Mirroring the J4 Code thread on ENG-1…"]);
      assert.strictEqual(calls(state, "api.updateIssue").length, 1);
    }),
  );
});

it.effect("ignores the created webhook that arrives after the answer", () => {
  const state = makeState();
  withLinkedThread(state);
  return run(state, ({ attach, sink, store }) =>
    Effect.gen(function* () {
      yield* seedOrganization("org-1");
      yield* attach.mirrorThread({ threadId: THREAD });
      yield* sink.handle(createdEvent({ sessionId: "session-attached", comment: "" }));

      assert.strictEqual((yield* store.listSessions({})).length, 1);
      assert.strictEqual(calls(state, "host.launchChat").length, 0);
      assert.deepStrictEqual(openingThoughts(state), ["Mirroring the J4 Code thread on ENG-1…"]);
    }),
  );
});

it.effect("lets a later mention of the issue launch work, once the intent is used", () => {
  const state = makeState();
  withLinkedThread(state);
  return run(state, ({ attach, sink, store }) =>
    Effect.gen(function* () {
      yield* seedOrganization("org-1");
      yield* attach.mirrorThread({ threadId: THREAD });
      yield* sink.handle(createdEvent({ sessionId: "session-mention" }));
      assert.strictEqual(calls(state, "host.launchChat").length, 1);
      assert.strictEqual((yield* store.getSession("session-mention"))?.origin, "mention");
    }),
  );
});

it.effect("says why a thread cannot be mirrored", () => {
  const state = makeState();
  return run(state, ({ attach }) =>
    Effect.gen(function* () {
      const code = (effect: ReturnType<typeof attach.mirrorThread>) =>
        effect.pipe(
          Effect.flip,
          Effect.map((error) => error.code),
        );
      yield* seedOrganization("org-1");

      assert.strictEqual(yield* code(attach.mirrorThread({ threadId: THREAD })), "not-found");

      state.links.set(THREAD, [link({ tracker: "github", key: "a/b#1" })]);
      assert.strictEqual(yield* code(attach.mirrorThread({ threadId: THREAD })), "invalid-input");

      withLinkedThread(state, link(), link({ key: "ENG-2" }));
      assert.strictEqual(yield* code(attach.mirrorThread({ threadId: THREAD })), "invalid-input");
      assert.strictEqual(
        yield* code(attach.mirrorThread({ threadId: THREAD, issueIdentifier: "ENG-7" })),
        "invalid-input",
      );

      withLinkedThread(state);
      yield* seedOrganization("org-1", { enabled: false });
      assert.strictEqual(yield* code(attach.mirrorThread({ threadId: THREAD })), "invalid-input");
      yield* seedOrganization("org-1", { accessRemoved: true });
      assert.strictEqual(yield* code(attach.mirrorThread({ threadId: THREAD })), "invalid-input");

      yield* seedOrganization("org-1");
      state.denied = "Acme";
      assert.strictEqual(
        yield* code(attach.mirrorThread({ threadId: THREAD })),
        "blocked-by-policy",
      );
      assert.strictEqual(calls(state, "api.createSessionOnIssue").length, 0);
    }),
  );
});

it.effect("needs a connected workspace", () => {
  const state = makeState();
  withLinkedThread(state);
  return run(state, ({ attach, store }) =>
    Effect.gen(function* () {
      yield* store.setConfig("enabled", "1");
      const error = yield* attach.mirrorThread({ threadId: THREAD }).pipe(Effect.flip);
      assert.strictEqual(error.code, "not-configured");
    }),
  );
});

it.effect(
  "an automatic attach follows the team switch, the cut-off and the link's identity",
  () => {
    const state = makeState();
    return run(state, ({ attach, store }) =>
      Effect.gen(function* () {
        yield* seedOrganization("org-1");
        yield* store.setConfig("attach_enabled_since", "2026-05-01T00:00:00.000Z");
        const sessionsMade = () => calls(state, "api.createSessionOnIssue").length;
        const onLinks = (...links: HostIssueLink[]) => attach.onLinks({ threadId: THREAD, links });

        // The Linear agent's own link, an older link and another tracker's link attach nothing.
        yield* onLinks(
          link({ source: "linear-agent" }),
          link({ linkedAt: "2026-04-01T00:00:00.000Z" }),
          link({ tracker: "github", key: "ENG-1" }),
        );
        assert.strictEqual(sessionsMade(), 0);

        // The switch is off for the team: the link stays declined after it is switched on.
        yield* seedOrganization("org-1", { mirrorLinkedThreads: false });
        yield* onLinks(link());
        assert.strictEqual(sessionsMade(), 0);
        yield* seedOrganization("org-1", { mirrorLinkedThreads: true });
        yield* onLinks(link());
        assert.strictEqual(sessionsMade(), 0);

        const fresh = link({ linkedAt: "2026-06-03T00:00:00.000Z" });
        yield* onLinks(fresh);
        assert.strictEqual(sessionsMade(), 1);

        // The same event again, and an unlink that still carries the link, attach nothing more.
        yield* onLinks(fresh);
        yield* onLinks(fresh, link({ key: "ENG-3", linkedAt: "2026-04-01T00:00:00.000Z" }));
        assert.strictEqual(sessionsMade(), 1);
      }),
    );
  },
);

it.effect("a link made again after an unlink is a new link and attaches again", () => {
  const state = makeState();
  return run(state, ({ attach, store }) =>
    Effect.gen(function* () {
      yield* seedOrganization("org-1");
      yield* store.setConfig("attach_enabled_since", "2026-05-01T00:00:00.000Z");
      yield* attach.onLinks({ threadId: THREAD, links: [link()] });
      // Unlinking ends the session; Linking again has a new `linkedAt`.
      yield* store.updateSession("session-attached", { state: "ended" }, LINKED_AT);
      state.createdSessionId = "session-again";
      yield* attach.onLinks({
        threadId: THREAD,
        links: [link({ linkedAt: "2026-06-02T00:00:00.000Z" })],
      });
      assert.strictEqual((yield* store.getSession("session-again"))?.state, "working");
      assert.strictEqual(calls(state, "api.createSessionOnIssue").length, 2);
    }),
  );
});

it.effect("writes the auto-attach cut-off once, on the first start", () => {
  const state = makeState();
  return run(state, ({ attach, store }) =>
    Effect.gen(function* () {
      yield* Effect.scoped(attach.start);
      const since = yield* store.getConfig("attach_enabled_since");
      assert.isNotNull(since);
      yield* TestClock.adjust("1 hour");
      yield* Effect.scoped(attach.start);
      assert.strictEqual(yield* store.getConfig("attach_enabled_since"), since);
    }),
  );
});
