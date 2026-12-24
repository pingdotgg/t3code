import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";

import {
  CheckRevisit,
  HostedPromptLinkLanding,
  HostedPromptLinkLandingEvents as Events,
  HostedPromptLinkLandingMessage as Msg,
} from "./HostedPromptLinkLanding.ts";

const appPath = "/new?prompt=Fix+the+build";
const opensApp = (s: { readonly current: { readonly pending: ReadonlyArray<unknown> } }) =>
  s.current.pending.some(
    (pending) =>
      (pending as { command: { name: string } }).command.name === "prompt-links/OpenDeepLink",
  );

it("the link page shows the remembered app choice and unticking forgets it (#63359)", () => {
  const s = Story.start(HostedPromptLinkLanding, { appPath, canContinue: true, opener: "app" });
  // A choice remembered before the page opened launches the app.
  s.resolve(CheckRevisit, false);
  assert.isTrue(opensApp(s));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(Msg.ToggledRemember({ remember: false })).emitted(Events.ChangedOpener({ opener: null }));
});

it("the link page remembers a choice made after ticking, and ticking after a choice saves it (#63359)", () => {
  const s = Story.start(HostedPromptLinkLanding, { appPath, canContinue: true, opener: null });
  assert.isFalse(opensApp(s));
  s.send(Msg.PressedOpenInApp());
  s.send(Msg.ToggledRemember({ remember: true })).emitted(Events.ChangedOpener({ opener: "app" }));
  s.send(Msg.PressedContinueHere()).emitted(
    Events.ChangedOpener({ opener: "browser" }),
    Events.ContinuedHere(),
  );
});

it("reloading the link page, or coming Back to it, does not open the app again, as apps/web (#64009)", () => {
  const s = Story.start(HostedPromptLinkLanding, { appPath, canContinue: true, opener: "app" });
  const check = s.current.pending.find(
    ({ command }) => command.name === "prompt-links/CheckRevisit",
  );
  // Back within the app restores this entry, which skips the check and so the launch.
  assert.isTrue(check?.command.skipOnRestore);
  s.resolve(CheckRevisit, true);
  assert.isFalse(opensApp(s));
});
