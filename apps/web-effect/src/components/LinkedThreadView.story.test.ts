import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Story from "effect/ui/testing/Story";
import * as Locator from "effect/ui/testing/Locator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";

import { AppRoute } from "../routes.ts";
import { THREAD_DETAILS } from "../../testkit/fixtures/ViewModels.ts";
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
      s.keepPending("names")
        .loaded("kept", { detail: null, working: false, error: null })
        .loaded("thread", { error: "gone" });

      s.send(LinkedThreadViewMessage.PressedRetry()).expectExact(RetryLinkedThread);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: props.viaEnvironmentId,
        linkedEnvironmentId: props.linkedEnvironmentId,
        threadId: props.threadId,
      });
      s.resolve(RetryLinkedThread, Component.noop);
    }),
  );

  it.effect("a read that stops no longer says the thread is working, as apps/web (#70495)", () =>
    Effect.gen(function* () {
      const shown = Object.values(THREAD_DETAILS)[0];
      assert.isDefined(shown);
      if (shown === undefined) return;
      // Its replies render through mounts this scene leaves out.
      const detail = { ...shown, items: [] };
      const s = yield* HtmlScene.make(LinkedThreadView, props);
      s.keepPending("names")
        .loaded("kept", { detail, working: true, error: null })
        .emitted(LinkedThreadViewEvents.LoadedTitle({ title: detail.title }))
        .loaded("thread", { error: null });
      s.expect(Locator.text("· Working", { exact: false })).toExist();
      // The stream failed: what the view last showed still says working.
      s.loaded("thread", { error: "gone" });
      s.expect(Locator.text("On a linked environment via Studio")).toExist();
      s.expect(Locator.text("· Working", { exact: false })).toBeAbsent();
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
        .loaded("kept", { detail: null, working: false, error: null })
        .loaded("thread", { error: null })
        .send(LinkedThreadViewMessage.PressedConnect())
        .expectExact(ConnectLinked);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        linkedEnvironmentId: props.linkedEnvironmentId,
        label: "Build box",
      });

      s.resolve(
        ConnectLinked,
        LinkedThreadViewMessage.FinishedConnect({ outcome: "manual", prefill, stayed: true }),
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
      const detail = Object.values(THREAD_DETAILS)[0];
      assert.isDefined(detail);
      if (detail === undefined) return;
      const { viaLabel: _, ...tab } = props;
      const s = yield* Story.make(LinkedThreadView, { ...tab, label: "Build box", header: false });
      s.keepPending("names")
        .loaded("environments", [{ environmentId: props.viaEnvironmentId, label: "Studio" }])
        .loaded("kept", { detail, working: false, error: null })
        .emitted(LinkedThreadViewEvents.LoadedTitle({ title: detail.title }))
        .loaded("thread", { error: null })
        .send(LinkedThreadViewMessage.PressedConnect())
        .expectExact(ConnectLinked);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        linkedEnvironmentId: props.linkedEnvironmentId,
        label: "Build box",
      });
      s.resolve(
        ConnectLinked,
        LinkedThreadViewMessage.FinishedConnect({
          outcome: "connected",
          prefill: null,
          stayed: true,
        }),
      ).emitted(LinkedThreadViewEvents.Connected({ stayed: true }));
    }),
  );

  it.effect(
    "a right panel tab's header goes back to the Subagents tab, opens the thread in the main view and closes, as apps/web LinkedThreadPane",
    () =>
      Effect.gen(function* () {
        const { viaLabel: _, ...tab } = props;
        const s = yield* Story.make(LinkedThreadView, {
          ...tab,
          label: "Build box",
          header: false,
          pane: { subagentsTab: true },
        });
        s.keepPending("names")
          .keepPending("environments")
          .keepPending("kept")
          .keepPending("thread")
          .send(LinkedThreadViewMessage.PressedBackToSubagents())
          .emitted(LinkedThreadViewEvents.RequestedBackToSubagents())
          .send(LinkedThreadViewMessage.PressedOpenInMainView())
          .emitted(LinkedThreadViewEvents.RequestedOpenInMainView())
          .send(LinkedThreadViewMessage.PressedClose())
          .emitted(LinkedThreadViewEvents.RequestedClose());
      }),
  );

  it.effect("a hidden tab stops reading the thread, and keeps showing what it read", () =>
    Effect.gen(function* () {
      const detail = Object.values(THREAD_DETAILS)[0];
      assert.isDefined(detail);
      if (detail === undefined) return;
      const { viaLabel: _, ...tab } = props;
      const s = yield* Story.make(LinkedThreadView, {
        ...tab,
        label: "Build box",
        header: false,
        visible: false,
      });
      s.keepPending("names")
        .loaded("environments", [])
        .loaded("kept", { detail, working: false, error: null })
        .emitted(LinkedThreadViewEvents.LoadedTitle({ title: detail.title }));
      assert.throws(() => s.loaded("thread", { error: null }), /disabled/);
      s.props((current) => ({ ...current, visible: true })).loaded("thread", { error: null });
    }),
  );

  it.effect(
    "pairing that needs a code opens Add environment only for a user still on the tab",
    () =>
      Effect.gen(function* () {
        const prefill = {
          environmentId: props.linkedEnvironmentId,
          label: "Build box",
          host: null,
        };
        const { viaLabel: _, ...tab } = props;
        const finish = (
          tabProps: { readonly visible: boolean; readonly active: boolean },
          stayed: boolean,
        ) =>
          Effect.map(
            Story.make(LinkedThreadView, {
              ...tab,
              label: "Build box",
              header: false,
              ...tabProps,
            }),
            (s) => {
              s.keepPending("names")
                .loaded("environments", [])
                .loaded("kept", { detail: null, working: false, error: null });
              if (tabProps.visible) s.loaded("thread", { error: null });
              return s
                .send(LinkedThreadViewMessage.PressedConnect())
                .resolve(
                  ConnectLinked,
                  LinkedThreadViewMessage.FinishedConnect({ outcome: "manual", prefill, stayed }),
                );
            },
          );
        const connectRoute = Router.Push.make({
          route: AppRoute.SettingsSection({
            params: { section: "connections" },
            search: { connect: "linked", label: "Build box" },
          }),
        });
        // apps/web asks only that the tab is in front: a closed panel still opens it.
        (yield* finish({ visible: false, active: true }, true))
          .expectExact(connectRoute)
          .resolve(Router.Push, "navigated");
        // A tab behind another, or a page left meanwhile, opens nothing; the notice keeps Enter code.
        const behind = yield* finish({ visible: false, active: false }, true);
        behind.expectNone();
        assert.deepStrictEqual(behind.model.prefill, prefill);
        (yield* finish({ visible: true, active: true }, false)).expectNone();
      }),
  );
});
