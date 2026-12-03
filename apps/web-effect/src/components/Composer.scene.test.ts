import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { ComposerNoDeps } from "./Composer.ts";
import { DismissedPromptSuggestions, DismissedProviderStatuses } from "./composer/composerState.ts";
import { MountPromptEditor } from "./composer/promptEditor/PromptEditor.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions: [],
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
} as const;

const surface = Locator.attr("data-chat-composer-surface", "true");
const prompt = Locator.attr("data-composer-prompt", "true");

describe("Composer on a phone", () => {
  // Only the innermost element with a handler gets an event, so a focusout handler on the prompt
  // kept the surface from ever seeing focus leave it, and the composer never rested again.
  it("rests as one row once focus leaves the prompt", () => {
    const s = HtmlScene.start(ComposerNoDeps, props);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.shared(DraftReviewComments, [])
      .shared(DismissedProviderStatuses, [])
      .shared(DismissedPromptSuggestions, [])
      .keepPending("settings")
      .keepPending("catalog")
      .keepPending("notices")
      .mounted(prompt, MountPromptEditor, { _tag: "Left" })
      .mediaQuery("(width < 40rem)", true)
      .fire(prompt, "focusin", { within: false })
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": false })
      .fire(prompt, "focusout", { within: false, disabled: false })
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": "true" });
  });
});
