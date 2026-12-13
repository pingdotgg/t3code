import type { ProviderApprovalOption } from "@t3tools/contracts";
import type { M } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  APPROVAL_DECISION_LABELS,
  localizeApprovalOptions,
} from "./ComposerPendingApprovalActions.logic";

// M is generic over the message it receives; mocks always answer with a string.
const mockM = (impl: (message: unknown) => string): M => vi.fn(impl) as unknown as M;

describe("localizeApprovalOptions", () => {
  it("resolves a provider option's label from the decision it stands for", () => {
    const resolve = mockM(() => "承認");

    const options = localizeApprovalOptions(
      [{ decision: "accept", label: "Allow once" }] satisfies ProviderApprovalOption[],
      resolve,
    );

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ decision: "accept", label: "承認" });
    expect(resolve).toHaveBeenCalledWith(APPROVAL_DECISION_LABELS.accept);
  });

  it("replaces the English label a provider adapter authored, not just the defaults'", () => {
    const resolve = mockM((message) => `JA:${String(message)}`);

    const labels = localizeApprovalOptions(
      [
        { decision: "accept", label: "Allow once" },
        { decision: "acceptForSession", label: "Allow for this thread" },
        { decision: "decline", label: "Deny" },
        { decision: "cancel", label: "Cancel" },
      ] satisfies ProviderApprovalOption[],
      resolve,
    );

    expect(labels.map((option) => option.label)).toEqual([
      `JA:${String(APPROVAL_DECISION_LABELS.accept)}`,
      `JA:${String(APPROVAL_DECISION_LABELS.acceptForSession)}`,
      `JA:${String(APPROVAL_DECISION_LABELS.decline)}`,
      `JA:${String(APPROVAL_DECISION_LABELS.cancel)}`,
    ]);
  });

  it("keeps the provider's warning while replacing its label", () => {
    const options = localizeApprovalOptions(
      [
        {
          decision: "acceptForSession",
          label: "Allow for this thread",
          warning: "Runs every shell command without asking again",
        },
      ] satisfies ProviderApprovalOption[],
      mockM(() => "このスレッドで常に許可"),
    );

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      decision: "acceptForSession",
      label: "このスレッドで常に許可",
      warning: "Runs every shell command without asking again",
    });
  });
});
