import { describe, expect, it } from "vite-plus/test";
import { MessageId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import {
  codexFeedbackNotice,
  submitCodexFeedback,
  type CodexFeedbackSubmission,
} from "./threadFeedback.ts";

describe("submitCodexFeedback", () => {
  const submission = {
    id: MessageId.make("feedback-message-1"),
    command: "/feedback The agent stopped early.",
    createdAt: "2026-08-23T00:00:00.000Z",
  } as const;

  it("reports upload progress and clears the draft before the upload finishes", async () => {
    let draft: string = submission.command;
    let finishUpload:
      | ((result: ReturnType<typeof AsyncResult.success<{ feedbackId: string }>>) => void)
      | undefined;
    const states: CodexFeedbackSubmission[] = [];
    const upload = new Promise<ReturnType<typeof AsyncResult.success<{ feedbackId: string }>>>(
      (resolve) => {
        finishUpload = resolve;
      },
    );

    const result = submitCodexFeedback({
      submission,
      clearDraft: () => {
        draft = "";
      },
      onUpdate: (state) => states.push(state),
      upload: () => {
        expect(draft).toBe("");
        return upload;
      },
    });

    expect(draft).toBe("");
    expect(states).toEqual([{ ...submission, status: "uploading" }]);
    expect(codexFeedbackNotice(states[0]!)).toEqual({
      title: "Sending feedback to OpenAI...",
      description: undefined,
    });

    draft = "Keep this newer message.";
    finishUpload?.(AsyncResult.success({ feedbackId: "codex-thread-1" }));
    await result;

    expect(draft).toBe("Keep this newer message.");
    expect(states.at(-1)).toEqual({
      ...submission,
      status: "sent",
      feedbackId: "codex-thread-1",
    });
    expect(codexFeedbackNotice(states.at(-1)!)?.description).toContain("codex-thread-1");
  });

  it("settles an unexpectedly rejected upload as a visible failure", async () => {
    const states: CodexFeedbackSubmission[] = [];
    const defect = new Error("Upload rejected.");

    const result = await submitCodexFeedback({
      submission,
      clearDraft: () => undefined,
      onUpdate: (state) => states.push(state),
      upload: () => Promise.reject(defect),
    });

    expect(AsyncResult.isFailure(result)).toBe(true);
    if (!AsyncResult.isFailure(result)) throw new Error("Expected the rejected upload to fail");
    expect(Cause.squash(result.cause)).toBe(defect);
    expect(states.at(-1)).toEqual({
      ...submission,
      status: "failed",
      errorMessage: "Upload rejected.",
    });
  });
});
