import { ComposerContextId } from "@t3tools/contracts";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadQueueRowControls } from "./threadQueueControlPresentation";

describe("threadQueueControlPresentation", () => {
  it.each([
    { busy: false, isEditing: false, expected: true },
    { busy: true, isEditing: false, expected: false },
    { busy: false, isEditing: true, expected: false },
  ])(
    "gates sending a stopped thread's queued message with $busy busy and $isEditing editing",
    ({ busy, isEditing, expected }) => {
      const controls = resolveThreadQueueRowControls({
        busy,
        isEditing,
        canPromoteToSteer: false,
        canSendNow: true,
        text: "Queued message",
      });

      expect(controls.canSend).toBe(expected);
    },
  );

  it("shows an assistant quote as its quoted text", () => {
    const href = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment:test" as never,
      threadId: "thread:test" as never,
      messageId: "message:assistant" as never,
      text: "Retry the sync after the lock clears.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
    });
    const controls = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      text: `[Assistant quote](${href}) Can we add a backoff here?`,
    });

    expect(controls.displayText).toBe(
      "Retry the sync after the lock clears. Can we add a backoff here?",
    );
  });

  it("shows a queued card answer without its grade, options or card tag", () => {
    expect(
      resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer: true,
        canSendNow: false,
        text: 'Quiz answer: "High", right. Options as shown: 1. "Low"; 2. "High". My thinking: it rises\n\n(card c-1)',
      }).displayText,
    ).toBe('Quiz answer: "High". My thinking: it rises');
  });

  it("shows context chips by their labels", () => {
    const environment = formatComposerContextReference({
      kind: "environment",
      contextId: ComposerContextId.make("environment_mac"),
      label: "MacBook",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: ComposerContextId.make("report"),
      label: "report.pdf",
    });
    const image = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("screenshot"),
      label: "screenshot.png",
    });

    expect(
      resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer: true,
        canSendNow: false,
        text: `Check ${environment} for ${file} ${image} `,
      }).displayText,
    ).toBe("Check MacBook for report.pdf screenshot.png");
  });

  it("keeps the row already open in the composer from being reopened or steered", () => {
    const editing = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isEditing: true,
      text: "Being edited",
    });

    expect(editing.isEditing).toBe(true);
    expect(editing.canEdit).toBe(false);
    expect(editing.canSend).toBe(false);
    expect(editing.canDismiss).toBe(true);
  });

  it("lets the owner cancel a guest's queued message but not rewrite it", () => {
    const guest = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isGuestMessage: true,
      text: "Why?",
    });

    expect(guest.canEdit).toBe(false);
    expect(guest.canDismiss).toBe(true);
  });
});
