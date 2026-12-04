import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component, Router } from "effect/ui";
import { Story } from "effect/ui/testing";

import { AppRoute } from "../routes.ts";
import { memoryThreads } from "../services/T3Server.test-fixtures.ts";
import {
  ConnectLinked,
  LinkedThreadView,
  LinkedThreadViewEvents,
  LinkedThreadViewMessage,
  RetryLinkedThread,
} from "./LinkedThreadView.ts";

const props = {
  viaEnvironmentId: EnvironmentId.make("via"),
  viaLabel: "Studio",
  linkedEnvironmentId: EnvironmentId.make("linked"),
  threadId: ThreadId.make("thread-1"),
  theme: "dark" as const,
};

describe("LinkedThreadView", () => {
  it.effect("reads the stopped thread again on Try again", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LinkedThreadView, props);
      s.keepPending("names").loaded("thread", { detail: null, working: false, error: "gone" });

      s.send(LinkedThreadViewMessage.PressedRetry()).expectExact(RetryLinkedThread);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: props.viaEnvironmentId,
        linkedEnvironmentId: props.linkedEnvironmentId,
        threadId: props.threadId,
      });
      s.resolve(RetryLinkedThread, Component.noop);
    }),
  );

  it.effect("opens Add environment for the machine when pairing can't happen in one step", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LinkedThreadView, props);
      const prefill = {
        environmentId: props.linkedEnvironmentId,
        label: "Build box",
        host: "http://build.local:3773",
      };
      const connectRoute = Router.Push.make({
        route: AppRoute.SettingsSection({
          params: { section: "connections" },
          search: { connect: "linked", label: "Build box", host: "http://build.local:3773" },
        }),
      });
      s.loaded("names", new Map([[props.linkedEnvironmentId, "Build box"]]))
        .loaded("thread", { detail: null, working: false, error: null })
        .send(LinkedThreadViewMessage.PressedConnect())
        .expectExact(ConnectLinked);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        linkedEnvironmentId: props.linkedEnvironmentId,
        label: "Build box",
      });

      s.resolve(
        ConnectLinked,
        LinkedThreadViewMessage.FinishedConnect({ outcome: "manual", prefill }),
      )
        .expectExact(connectRoute)
        .resolve(Router.Push, "navigated");
      // The notice's Enter code opens it again for the same machine.
      s.send(LinkedThreadViewMessage.PressedEnterCode())
        .expectExact(connectRoute)
        .resolve(Router.Push, "navigated");
    }),
  );

  it.effect("in a right panel tab it names the tab, and hands the thread over once paired", () =>
    Effect.gen(function* () {
      const detail = Object.values(memoryThreads)[0];
      assert.isDefined(detail);
      if (detail === undefined) return;
      const { viaLabel: _, ...tab } = props;
      const s = yield* Story.make(LinkedThreadView, { ...tab, label: "Build box", header: false });
      s.keepPending("names")
        .loaded("environments", [{ environmentId: props.viaEnvironmentId, label: "Studio" }])
        .loaded("thread", { detail, working: false, error: null })
        .emitted(LinkedThreadViewEvents.LoadedTitle({ title: detail.title }))
        .send(LinkedThreadViewMessage.PressedConnect())
        .expectExact(ConnectLinked);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        linkedEnvironmentId: props.linkedEnvironmentId,
        label: "Build box",
      });
      s.resolve(
        ConnectLinked,
        LinkedThreadViewMessage.FinishedConnect({ outcome: "connected", prefill: null }),
      ).emitted(LinkedThreadViewEvents.Connected());
    }),
  );
});
