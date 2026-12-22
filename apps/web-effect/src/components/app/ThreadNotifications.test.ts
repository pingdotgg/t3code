import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { I18n } from "../../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID, SHELL_STATE } from "../../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../../ui/index.ts";
import {
  CheckPageInView,
  CloseThreadNotification,
  notificationKindOf,
  PlaySound,
  ShowSystemNotification,
  readSince,
  ThreadNotificationsMessage,
  ThreadNotificationsNoDeps,
} from "./ThreadNotifications.ts";

it("toasts a newly completed run on another thread, not a thread marked unread", () => {
  const base = SHELL_STATE.threads[0]!;
  const done = {
    ...base,
    id: ThreadId.make("thread-2"),
    latestRunCompletedAt: "2026-11-25T22:05:00.000Z",
  };
  const seenBefore = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  assert.strictEqual(notificationKindOf(done, seenBefore), "completion");
  // Marking the thread unread moves nothing the toast is about.
  const unread = { ...done, lastVisitedAt: "2026-11-25T22:00:00.000Z" };
  assert.strictEqual(
    notificationKindOf(unread, {
      approval: false,
      completedAt: done.latestRunCompletedAt,
      failed: false,
      guestMessages: 0,
      visitedAt: null,
    }),
    null,
  );
});

it("announces a failed run, a usage limit and a guest's message, as apps/web", () => {
  const base = SHELL_STATE.threads[0]!;
  const seen = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  assert.strictEqual(notificationKindOf({ ...base, status: "failed" }, seen), "failed");
  assert.strictEqual(
    notificationKindOf({ ...base, lastError: "limit", lastErrorClass: "usage_limit" }, seen),
    "limited",
  );
  // A failure already seen is not news again.
  assert.strictEqual(
    notificationKindOf({ ...base, status: "failed" }, { ...seen, failed: true }),
    null,
  );
  assert.strictEqual(notificationKindOf({ ...base, pendingGuestMessageCount: 1 }, seen), "request");
});

it("hears a thread read on another client by its later visit", () => {
  const base = SHELL_STATE.threads[0]!;
  const seen = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  const visited = { ...base, lastVisitedAt: "2026-11-25T22:06:00.000Z" };
  assert.isTrue(readSince(visited, seen));
  assert.isFalse(readSince(visited, { ...seen, visitedAt: visited.lastVisitedAt }));
  assert.isFalse(readSince({ ...base, lastVisitedAt: null }, seen));
});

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
    s.shared(I18n, { locale: "en" }).loaded("shells", env, SHELL_STATE);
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
    s.shared(I18n, { locale: "en" }).loaded("shells", env, SHELL_STATE);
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

it.effect("the open thread still notifies while it is in its own window, as apps/web", () =>
  Effect.gen(function* () {
    const env = { environmentId: LOCAL_ENVIRONMENT_ID };
    const base = SHELL_STATE.threads[0]!;
    const thread = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: base.id };
    const done = (at: string) => ({
      ...SHELL_STATE,
      threads: [{ ...base, latestRunCompletedAt: at }],
    });
    const s = yield* Story.make(ThreadNotificationsNoDeps, {
      environments: [env],
      activeThread: thread,
      scopedProjects: null,
      inAppNotifications: true,
      notificationMode: "off",
    });
    s.shared(I18n, { locale: "en" }).loaded("shells", env, SHELL_STATE);
    s.subscription(
      `active::${threadKey(thread)}`,
      ThreadNotificationsMessage.OpenedThread({ thread }),
    );
    for (const kind of ["completion", "approval", "input", "failed", "limited", "request"]) {
      s.sent(Toast.Owner, Toast.close(`${kind}|${threadKey(thread)}`));
    }
    s.resolve(CloseThreadNotification, Component.noop);
    // Shown in the main window, its completion is no news.
    s.loaded("shells", env, done("2026-11-25T22:05:00.000Z")).expectNone();
    // The main window has only a placeholder for a popped-out thread.
    s.props((props) => ({ ...props, poppedOut: [thread] }));
    const notification = {
      thread,
      projectId: base.projectId,
      title: base.title,
      kind: "completion" as const,
    };
    s.loaded("shells", env, done("2026-11-25T22:10:00.000Z"))
      .expectExact(CheckPageInView.make({ notification }))
      .resolve(CheckPageInView, Component.noop);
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
      s.shared(I18n, { locale: "en" }).loaded("shells", env, SHELL_STATE);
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
