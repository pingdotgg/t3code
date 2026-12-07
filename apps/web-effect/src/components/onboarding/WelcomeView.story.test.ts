import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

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
  s.send(WelcomeMessage.CompletedOnboarding()).emitted(WelcomeEvents.Finished());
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
