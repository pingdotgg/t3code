import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../../i18n/I18n.ts";
import { DesktopWindow } from "../../lib/desktop.ts";
import { LOCAL_ENVIRONMENT_ID, SHELL_STATE } from "../../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../../ui/index.ts";
import {
  CheckPageInView,
  CloseThreadNotification,
  parseThreadToastId,
  PlaySound,
  ShowSystemNotification,
  ThreadNotificationsMessage,
  ThreadNotificationsNoDeps,
} from "./ThreadNotifications.ts";

it.effect("threads outside the sidebar's project filter stay quiet, as apps/web (#51172)", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const done = (at: string) => ({
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: at }],
    });
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: null,
      scopedProjects: [{ environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("other") }],
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    // Filtered to another project: the completed run is no news here.
    s.loaded("shells", env, done("2026-11-25T22:05:00.000Z"));
    s.props((props) => ({ ...props, scopedProjects: null }));
    s.loaded("shells", env, done("2026-11-25T22:10:00.000Z")).resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `completion|${threadKey(thread)}`,
        variant: "success",
        title: "Thread completed",
        description: base.title,
      }),
    );
    // Filtering to another project closes the toast.
    s.props((props) => ({
      ...props,
      scopedProjects: [{ environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("other") }],
    }));
    s.subscription(
      `left-scope::${threadKey(thread)}`,
      ThreadNotificationsMessage.LeftProjectScope({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    assert.deepStrictEqual(s.current.model.toasted, []);
  }),
);

it.effect("a removed environment's toasts close, as apps/web", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: null,
      scopedProjects: null,
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    s.loaded("shells", env, {
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: "2026-11-25T22:10:00.000Z" }],
    }).resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `completion|${threadKey(thread)}`,
        variant: "success",
        title: "Thread completed",
        description: base.title,
      }),
    );
    s.props((props) => ({ ...props, environments: [] }));
    s.subscription(
      `removed-environment::${threadKey(thread)}`,
      ThreadNotificationsMessage.LeftProjectScope({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    assert.deepStrictEqual(s.current.model.toasted, []);
  }),
);

it.effect("threads in an environment the sidebar hides stay quiet, as apps/web (#68989)", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const done = (at: string) => ({
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: at }],
    });
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: null,
      scopedProjects: null,
      excludedEnvironmentIds: [LOCAL_ENVIRONMENT_ID],
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    // Its environment hidden: the completed run is no news here.
    s.loaded("shells", env, done("2026-11-25T22:05:00.000Z"));
    s.props((props) => ({ ...props, excludedEnvironmentIds: [] }));
    s.loaded("shells", env, done("2026-11-25T22:10:00.000Z")).resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `completion|${threadKey(thread)}`,
        variant: "success",
        title: "Thread completed",
        description: base.title,
      }),
    );
    // Hiding its environment closes the toast.
    s.props((props) => ({ ...props, excludedEnvironmentIds: [LOCAL_ENVIRONMENT_ID] }));
    s.subscription(
      `left-scope::${threadKey(thread)}`,
      ThreadNotificationsMessage.LeftProjectScope({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    assert.deepStrictEqual(s.current.model.toasted, []);
  }),
);

it.effect("a run that ended on blocked tool calls asks for the user, as apps/web (#64565)", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "input" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: null,
      scopedProjects: null,
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    s.loaded("shells", env, {
      ...SHELL_STATE,
      threads: [
        {
          ...base,
          latestRunCompletedAt: "2026-11-25T22:05:00.000Z",
          latestRunPermissionDenied: true,
        },
      ],
    }).expectExact(CheckPageInView);
    // It is announced as asking for input, not as a finished thread.
    assert.deepStrictEqual(s.pending[0]?.command.args, { notification });
    s.resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `input|${threadKey(thread)}`,
        variant: "warning",
        title: "Input needed",
        description: base.title,
      }),
    );
  }),
);

it.effect("opening a side chat closes its finished notification, as apps/web (#65851)", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: ThreadId.make("parent") },
      shownSideChat: null,
      scopedProjects: null,
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    const parent = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: ThreadId.make("parent") };
    s.subscription(
      `active::${threadKey(parent)}`,
      ThreadNotificationsMessage.OpenedThread({ thread: parent }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(parent)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    s.loaded("shells", env, {
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: "2026-11-25T22:05:00.000Z" }],
    }).resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `completion|${threadKey(thread)}`,
        variant: "success",
        title: "Thread completed",
        description: base.title,
      }),
    );
    // The chat comes to the front of the parent's panel.
    s.props((props) => ({ ...props, shownSideChat: thread }));
    s.subscription(
      `side-chat::${threadKey(thread)}`,
      ThreadNotificationsMessage.OpenedThread({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    assert.deepStrictEqual(s.current.model.toasted, []);
  }),
);

it.effect("a toast closes once the tag filter hides its thread, as apps/web (#29053)", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: null,
      scopedProjects: null,
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" })
      .shared(DesktopWindow, false)
      .loaded("shells", env, SHELL_STATE);
    s.loaded("shells", env, {
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: "2026-11-25T22:05:00.000Z" }],
    }).resolve(
      CheckPageInView,
      ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: `completion|${threadKey(thread)}`,
        variant: "success",
        title: "Thread completed",
        description: base.title,
      }),
    );
    // The filter turns on: the shell leaves the thread out and names it hidden.
    s.loaded("shells", env, { ...SHELL_STATE, threads: [], hiddenThreadIds: new Set([base.id]) });
    s.subscription(
      `tag-hidden::${threadKey(thread)}`,
      ThreadNotificationsMessage.HidThreadByTag({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    assert.deepStrictEqual(s.current.model.toasted, []);
  }),
);

it.effect(
  "finished turns stay quiet when only a thread that needs you alerts, as apps/web (#61466)",
  () =>
    Effect.gen(function* () {
      const env = { environmentId: LOCAL_ENVIRONMENT_ID };
      const base = SHELL_STATE.threads[0]!;
      const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
      const s = yield* Story.make(ThreadNotificationsNoDeps, {
        environments: [env],
        activeThread: null,
        scopedProjects: null,
        inAppNotifications: false,
        notificationMode: "notifications-and-sound",
        notificationsOnlyWhenNeeded: true,
      });
      s.shared(I18n, { locale: "en" })
        .shared(DesktopWindow, false)
        .loaded("shells", env, SHELL_STATE);
      const notify = (kind: "completion" | "failed") => ({
        thread,
        projectId: base.projectId,
        title: base.title,
        kind,
      });
      const completion = notify("completion");
      s.loaded("shells", env, {
        ...SHELL_STATE,
        threads: [{ ...base, latestRunCompletedAt: "2026-11-25T22:05:00.000Z" }],
      }).expectExact(CheckPageInView.make({ notification: completion }));
      s.resolve(
        CheckPageInView,
        ThreadNotificationsMessage.CheckedPageInView({ notification: completion, inView: false }),
      ).expectNone();

      const failed = notify("failed");
      s.loaded("shells", env, {
        ...SHELL_STATE,
        threads: [{ ...base, latestRunCompletedAt: "2026-11-25T22:05:00.000Z", status: "failed" }],
      }).expectExact(
        CheckPageInView.make({ notification: failed }),
        PlaySound.make({ kind: "input" }),
      );
      s.resolve(PlaySound, Component.noop);
      s.resolve(
        CheckPageInView,
        ThreadNotificationsMessage.CheckedPageInView({ notification: failed, inView: false }),
      ).expectExact(
        ShowSystemNotification.make({
          thread,
          title: "Thread failed",
          body: base.title,
          kind: "failed",
        }),
      );
      s.resolve(ShowSystemNotification, Component.noop);
    }),
);

it.effect(
  "a finished side chat notifies, and opens in its parent's panel, while its requests stay with the parent, as apps/web (#63999)",
  () =>
    Effect.gen(function* () {
      const env = { environmentId: LOCAL_ENVIRONMENT_ID };
      const parent = SHELL_STATE.threads[0]!;
      const side = {
        ...parent,
        id: ThreadId.make("side-chat"),
        title: "Side question",
        sideChatParentId: parent.id,
      };
      const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: side.id };
      const withSide = (fields: Partial<typeof side>) => ({
        ...SHELL_STATE,
        unlistedThreads: [{ ...side, ...fields }],
      });
      const s = yield* Story.make(ThreadNotificationsNoDeps, {
        environments: [env],
        activeThread: null,
        scopedProjects: null,
        inAppNotifications: true,
        notificationMode: "off",
      });
      s.shared(I18n, { locale: "en" })
        .shared(DesktopWindow, false)
        .loaded("shells", env, withSide({}));
      // Its approval notifies through the parent's row, not as its own.
      s.loaded("shells", env, withSide({ hasPendingApproval: true })).expectNone();
      const notification = {
        thread,
        projectId: side.projectId,
        title: side.title,
        kind: "completion" as const,
        sideChatOf: parent.id,
      };
      s.loaded("shells", env, withSide({ latestRunCompletedAt: "2026-11-25T22:05:00.000Z" }))
        .expectExact(CheckPageInView.make({ notification }))
        .resolve(
          CheckPageInView,
          ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
        );
      const id = `completion|${threadKey(thread)}|${parent.id}`;
      s.sent(
        Toast.Owner,
        Toast.add({
          id,
          variant: "success",
          title: "Thread completed",
          description: "Side question",
        }),
      );
      assert.deepStrictEqual(parseThreadToastId(id), {
        kind: "completion",
        thread,
        sideChatOf: parent.id,
      });
    }),
);

it.effect(
  "a failed side chat's follow-up that fails again is announced as failed, once, as apps/web (#67305)",
  () =>
    Effect.gen(function* () {
      const env = { environmentId: LOCAL_ENVIRONMENT_ID };
      const base = SHELL_STATE.threads[0]!;
      const parent = ThreadId.make("parent");
      const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
      const notification = {
        thread,
        projectId: base.projectId,
        title: base.title,
        kind: "failed" as const,
        sideChatOf: parent,
      };
      const shells = (completedAt: string) => ({
        ...SHELL_STATE,
        threads: [],
        unlistedThreads: [
          {
            ...base,
            sideChatParentId: parent,
            status: "failed",
            lastError: "The run failed.",
            latestRunCompletedAt: completedAt,
          },
        ],
      });
      const s = yield* Story.make(ThreadNotificationsNoDeps, {
        environments: [env],
        activeThread: null,
        scopedProjects: null,
        inAppNotifications: true,
        notificationMode: "off",
      });
      s.shared(I18n, { locale: "en" })
        .shared(DesktopWindow, false)
        .loaded("shells", env, shells("2026-09-13T07:00:01.000Z"));
      s.loaded("shells", env, shells("2026-09-13T07:05:00.000Z")).expectExact(CheckPageInView);
      assert.deepStrictEqual(s.pending[0]?.command.args, { notification });
      s.resolve(
        CheckPageInView,
        ThreadNotificationsMessage.CheckedPageInView({ notification, inView: true }),
      );
      s.sent(
        Toast.Owner,
        Toast.add({
          id: `failed|${threadKey(thread)}|${parent}`,
          variant: "error",
          title: "Thread failed",
          description: base.title,
        }),
      );
      // The same result pushed again is no news.
      s.loaded("shells", env, shells("2026-09-13T07:05:00.000Z"));
      assert.deepStrictEqual(s.pending, []);
    }),
);
