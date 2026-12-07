import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { WelcomeEvents, WelcomeMessage, WelcomeView } from "./WelcomeView.ts";

it("holds the page from Start until the landing, with apps/web's toast", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
  });
  const settle = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  settle();
  const held = () =>
    s.current.subscriptions().some((key) => key.startsWith("effect/ui/Router/blocked"));
  assert.isFalse(held());

  s.send(WelcomeMessage.PressedStart());
  settle();
  assert.isTrue(held());
  // No unload warning while it holds, as apps/web's blocker.
  assert.isTrue(s.current.subscriptions().some((key) => key.includes("welcome-finishing-unload")));

  const blockedKey = s.current
    .subscriptions()
    .find((key) => key.startsWith("effect/ui/Router/blocked"));
  s.subscription(blockedKey!, WelcomeMessage.TriedLeavingWhileFinishing()).sent(
    Toast.Owner,
    Toast.add({
      id: "welcome-finishing",
      variant: "info",
      title: "Finishing setup",
      description: "One moment.",
    }),
  );
  assert.isTrue(
    s.current.pending.some((pending) => pending.command.name === "t3/DeclineNavigation"),
  );
  settle();

  // The hold ends before the landing, whose own navigation goes through.
  s.send(WelcomeMessage.CompletedOnboarding({ project: null })).emitted(
    WelcomeEvents.Finished({ project: null }),
  );
  assert.isFalse(held());
});

it("lets go of the page when finishing setup fails", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.FailedAction({ message: "Could not save" }));
  assert.isFalse(
    s.current.subscriptions().some((key) => key.startsWith("effect/ui/Router/blocked")),
  );
});

const projectA = ProjectId.make("project-a");
const progressOf = (threads: number) => ({
  attempts: {},
  imported: { "/work/a": projectA },
  withHistory: threads > 0 ? { "/work/a": projectA } : {},
  threads: { "/work/a": threads },
});

const started = () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s;
};

it("lands in the project that brought history, with apps/web's count", () => {
  const s = started();
  s.send(
    WelcomeMessage.FinishedImport({
      progress: progressOf(12),
      selection: ["/work/a"],
      importedProjects: 1,
      skippedThreads: 0,
    }),
  );
  const complete = s.current.pending.find(
    (pending) => pending.command.name === "onboarding/CompleteSetup",
  );
  assert.deepInclude(complete?.command.args, {
    environmentId: memoryEnvironmentId,
    landing: projectA,
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const project = { environmentId: memoryEnvironmentId, projectId: projectA };
  s.send(WelcomeMessage.CompletedOnboarding({ project }))
    .emitted(WelcomeEvents.Finished({ project }))
    .sent(
      Toast.Owner,
      Toast.add({ id: "welcome-import-success", variant: "success", title: "Imported 12 threads" }),
    );
});

it("warns in apps/web's words when some history was not imported", () => {
  const s = started();
  s.send(
    WelcomeMessage.FinishedImport({
      progress: progressOf(1),
      selection: ["/work/a", "/work/b"],
      importedProjects: 1,
      skippedThreads: 3,
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.CompletedOnboarding({ project: null }))
    .emitted(WelcomeEvents.Finished({ project: null }))
    .sent(
      Toast.Owner,
      Toast.add({
        id: "welcome-import-warning",
        variant: "warning",
        title: "Some history was not imported",
        description: "Imported 1 thread. 3 threads could not be imported.",
        timeout: 0,
      }),
    );
});

it("keeps the import when setup can't be saved, so Start again resumes it", () => {
  const s = started();
  const progress = progressOf(2);
  s.send(
    WelcomeMessage.FinishedImport({
      progress,
      selection: ["/work/a"],
      importedProjects: 1,
      skippedThreads: 0,
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.FailedCompleteSetup()).sent(
    Toast.Owner,
    Toast.add({
      id: "welcome-complete-error",
      variant: "error",
      title: "Could not finish setup",
      description: "Your settings could not be saved. Try again.",
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  const again = s.current.pending.findLast(
    (pending) => pending.command.name === "onboarding/RunImport",
  );
  assert.deepInclude(again?.command.args, { progress });
});
