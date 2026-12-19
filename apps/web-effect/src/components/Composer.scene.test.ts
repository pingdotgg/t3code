import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import { HtmlScene } from "effect/ui/html/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the model picker's kit child
import { Popover, PopoverEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { ComposerNoDeps, LoadComposerState } from "./Composer.ts";
import { ComposerMessage } from "./composer/composerState.ts";
import { ReturnStashFocus } from "./composer/stashFocus.ts";
import { DismissedPromptSuggestions, DismissedProviderStatuses } from "./composer/composerState.ts";
import { MountPromptEditor } from "./composer/promptEditor/PromptEditor.ts";
import { MeasurePermissionsFit } from "./composer/permissionsFit.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import { DraftPendingKeys } from "./composer/pendingKeys.ts";
import { CodexFeedbackSubmissions } from "./composer/codexFeedback.ts";
import { HeldSendFailures } from "./composer/heldSends.ts";
import { PendingFileDrops } from "./composer/pendingFileDrops.ts";
import { DraftUploads } from "../services/AttachmentUploads.ts";
import {
  DismissedUpdateFailures,
  NoticeUpdatesRunning,
  StoredVersionMismatchDismissals,
} from "../domain/updates/versionSkew.ts";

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
const restingPicker = Locator.inside(
  Locator.attr("data-chat-composer-resting-controls", "true"),
  Locator.attr("data-chat-provider-model-picker", "true"),
);

const restingScene = () => {
  const s = HtmlScene.start(ComposerNoDeps, props);
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(PendingFileDrops, [])
    .shared(DraftUploads, {})
    .shared(DismissedProviderStatuses, [])
    .shared(DismissedPromptSuggestions, [])
    .shared(DismissedUpdateFailures, [])
    .shared(StoredVersionMismatchDismissals, { keys: [] })
    .shared(NoticeUpdatesRunning, false)
    .keepPending("settings")
    .keepPending("catalog")
    .keepPending("notices")
    .mounted(prompt, MountPromptEditor, { _tag: "Left" })
    .expectMount(MeasurePermissionsFit({ host: "self" }))
    .mediaQuery("(width < 40rem)", true)
    .expectMount(MeasurePermissionsFit({ host: "parent" }));
};

describe("Composer on a phone", () => {
  // Only the innermost element with a handler gets an event, so a focusout handler on the prompt
  // kept the surface from ever seeing focus leave it, and the composer never rested again.
  it("rests as one row once focus leaves the prompt", () => {
    restingScene()
      .fire(prompt, "focusin", { within: false })
      .expectMount(MeasurePermissionsFit({ host: "self" }))
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": false })
      .fire(prompt, "focusout", { within: false, disabled: false })
      .expectMount(MeasurePermissionsFit({ host: "parent" }))
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": "true" });
  });

  // apps/web keeps the model picker in a second row of the resting card, and a menu opened from
  // it leaves the composer resting instead of expanding it under the menu.
  it("keeps the model picker in the resting card and stays resting while it opens", () => {
    restingScene()
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": "true" })
      .expect(restingPicker)
      .toExist()
      .fire(restingPicker, "focusin", { within: false })
      .expectIgnored()
      .childEmit(
        Popover,
        "model",
        PopoverEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(surface)
      .toHaveAttributes({ "data-chat-composer-mobile-collapsed": "true" })
      .expect(restingPicker)
      .toHaveAttributes({ "aria-expanded": "true" });
  });
});

// apps/web's stash menu remembers what had focus when it opened and gives focus back on Escape.
it("the open stash gives focus back to its opener once Escape closes it", () => {
  const s = HtmlScene.start(ComposerNoDeps, props);
  for (const pending of s.current.pending) {
    if (pending.command.name !== "t3/ComposerLoadState") s.keepPending(pending.command);
  }
  s.shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {})
    .shared(DismissedProviderStatuses, [])
    .shared(DismissedPromptSuggestions, [])
    .shared(PendingFileDrops, [])
    .shared(DismissedUpdateFailures, [])
    .shared(StoredVersionMismatchDismissals, { keys: [] })
    .shared(NoticeUpdatesRunning, false)
    .keepPending("settings")
    .keepPending("catalog")
    .keepPending("notices")
    .resolve(
      LoadComposerState,
      ComposerMessage.CompletedLoadComposerState({
        draft: null,
        stash: [
          {
            id: "stash-1",
            createdAt: "2026-12-07T10:00:00.000Z",
            text: "Park this idea",
            attachments: [],
            previews: {},
          },
        ],
      }),
    )
    .mounted(prompt, MountPromptEditor, { _tag: "Left" })
    .expectMount(MeasurePermissionsFit({ host: "self" }))
    .fire(Locator.attr("data-prompt-stash-badge", "true"), "click")
    .expectMount(ReturnStashFocus({}));
});
