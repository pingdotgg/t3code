import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import { describe, expect, it, vi } from "vite-plus/test";

import { isComposerSubmissionBlocked, submitComposerDraft } from "./composerSubmission";

const extensionSnapshot: ComposerSnapshot = Object.freeze({
  environmentId: "origin-environment",
  projectId: "project-a",
  threadId: "origin-thread",
  draftKey: "origin-draft",
  revision: 3,
  text: "Original draft",
  attachmentCount: 1,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
});

describe("submitComposerDraft", () => {
  it("keeps an oversized draft editable and sends a corrected follow-up", () => {
    let draft = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    let validationMessage: string | null = null;
    const dispatchedDrafts: string[] = [];
    const preventDefault = vi.fn();

    const submit = () => {
      const result = submitComposerDraft({
        prompt: draft,
        submissionTarget: "provider-turn",
        event: { preventDefault },
        onSend: () => {
          dispatchedDrafts.push(draft);
        },
      });
      validationMessage = result.validationMessage;
    };

    submit();

    expect(dispatchedDrafts).toEqual([]);
    expect(draft).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    expect(validationMessage).toBe(
      "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
    );
    expect(preventDefault).toHaveBeenCalledOnce();

    draft = "Corrected prompt";
    submit();

    expect(dispatchedDrafts).toEqual(["Corrected prompt"]);
    expect(validationMessage).toBeNull();
  });

  it("does not finish submission when the send boundary rejects composed provider input", () => {
    const preventDefault = vi.fn();

    const result = submitComposerDraft({
      prompt: "Sendable raw draft",
      submissionTarget: "provider-turn",
      event: { preventDefault },
      onSend: () => false,
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: false });
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it.each(["unavailable", "throws"])(
    "blocks a provider turn when the required extension %s, while permitting question answers",
    (failure) => {
      const onSend = vi.fn();
      const validate = vi.fn(() => {
        if (failure === "throws") throw new Error("The selected policy failed.");
        return { decision: "reject", message: "The selected policy is unavailable." } as const;
      });
      const extension = { snapshot: extensionSnapshot, registry: { validate } };
      const result = submitComposerDraft({
        prompt: "Send this draft",
        submissionTarget: "provider-turn",
        event: undefined,
        extension,
        onSend,
      });
      expect(result.didDispatch).toBe(false);
      if (failure === "throws") {
        expect(result.validationMessage).toBeTruthy();
      } else {
        expect(result.validationMessage).toBe("The selected policy is unavailable.");
      }
      expect(onSend).not.toHaveBeenCalled();

      expect(
        submitComposerDraft({
          prompt: "An answer to an existing request",
          submissionTarget: "pending-user-input",
          event: undefined,
          extension,
          onSend,
        }),
      ).toEqual({ validationMessage: null, didDispatch: true });
      expect(onSend).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ submissionTarget: "provider-turn" }),
      );
    },
  );

  it("validates detached text with its captured origin and an immutable current snapshot", () => {
    const validated: ComposerIntent[] = [];
    const onSend = vi.fn();
    const extension = {
      snapshot: extensionSnapshot,
      dispatchMode: "queue" as const,
      registry: {
        validate: (intent: ComposerIntent) => {
          validated.push(intent);
          return { decision: "allow" } as const;
        },
      },
    };
    const transcript = "A transcript completed after navigating away.";
    const result = submitComposerDraft({
      prompt: transcript,
      submissionTarget: "provider-turn",
      event: undefined,
      extension,
      onSend,
    });
    expect(result).toEqual({ validationMessage: null, didDispatch: true });
    expect(validated).toEqual([
      {
        snapshot: {
          environmentId: "origin-environment",
          projectId: "project-a",
          threadId: "origin-thread",
          draftKey: "origin-draft",
          revision: 4,
          text: "A transcript completed after navigating away.",
          attachmentCount: 1,
          canEdit: true,
          canSubmit: true,
          disabledReason: null,
          isRunning: false,
        },
        dispatchMode: "queue",
        submissionTarget: "provider-turn",
      },
    ]);
    expect(Object.isFrozen(validated[0]?.snapshot)).toBe(true);
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("validates an attachment that finished compressing since the last render", () => {
    const attachmentsInDraft = 1;
    const validatedCounts: number[] = [];
    const onSend = vi.fn();
    const extension = {
      snapshot: { ...extensionSnapshot, attachmentCount: 0 },
      registry: {
        validate: (intent: ComposerIntent) => {
          validatedCounts.push(intent.snapshot.attachmentCount);
          return intent.snapshot.attachmentCount > 0
            ? ({ decision: "reject", message: "Attachments need review." } as const)
            : ({ decision: "allow" } as const);
        },
      },
    };
    const result = submitComposerDraft({
      prompt: "Send this draft",
      submissionTarget: "provider-turn",
      event: undefined,
      extension,
      readAttachmentCount: () => attachmentsInDraft,
      onSend,
    });
    expect(result.didDispatch).toBe(false);
    expect(result.validationMessage).toBe("Attachments need review.");
    expect(onSend).not.toHaveBeenCalled();
    expect(validatedCounts).toEqual([1]);
  });

  it("keeps the host input limit authoritative before extension validation", () => {
    const validate = vi.fn(() => ({ decision: "allow" }) as const);
    const onSend = vi.fn();
    const result = submitComposerDraft({
      prompt: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
      submissionTarget: "provider-turn",
      event: undefined,
      extension: { snapshot: extensionSnapshot, registry: { validate } },
      onSend,
    });
    expect(result.didDispatch).toBe(false);
    expect(result.validationMessage).toBeTruthy();
    expect(validate).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("isComposerSubmissionBlocked", () => {
  const sendBlocked = {
    noProviderAvailable: true,
    sendDisabledReason: "Messages loading",
    attachmentBlockReason: null,
    environmentUnavailable: false,
  };

  // regression: #9318
  it("lets a pending answer through while provider-turn sends are blocked", () => {
    expect(
      isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "pending-user-input" }),
    ).toBe(false);
    expect(isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "provider-turn" })).toBe(
      true,
    );
  });
});
