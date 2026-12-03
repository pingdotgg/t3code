import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component, Router } from "effect/ui";
import { Story } from "effect/ui/testing";

import { AppRoute } from "../routes.ts";
import {
  ConnectLinked,
  LinkedThreadView,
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
});
