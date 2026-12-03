import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { DecisionCardList } from "./DecisionCardList";
import type {
  ParsedDecisionCard,
  ResolvedDecisionCard,
} from "@t3tools/client-runtime/decision-cards";

const card = (overrides?: Partial<ParsedDecisionCard>): ParsedDecisionCard => ({
  id: "c1",
  kind: "decision",
  title: "Continue?",
  body: null,
  options: [
    { id: "approve", label: "Approve", replyText: "Approve", tone: "positive" },
    { id: "deny", label: "Deny", replyText: "Deny", tone: "destructive" },
  ],
  allowFreeform: false,
  ...overrides,
});

const resolved = (
  resolution: ResolvedDecisionCard["resolution"],
  cardOverrides?: Partial<ParsedDecisionCard>,
): ResolvedDecisionCard => ({
  card: card(cardOverrides),
  messageId: "m1",
  resolution,
  matchedPullRequest: null,
});

const open = (cardOverrides?: Partial<ParsedDecisionCard>) =>
  resolved({ status: "open" }, cardOverrides);

function renderList(
  cards: ReadonlyArray<ResolvedDecisionCard>,
  opts?: { canReply?: boolean; onSendReply?: (text: string) => Promise<void> },
) {
  const onSendReply = opts?.onSendReply ?? vi.fn().mockResolvedValue(undefined);
  return {
    onSendReply,
    props: {
      cards,
      canReply: opts?.canReply ?? true,
      onSendReply,
    },
  };
}

const buttonByText = (label: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);

describe("DecisionCardList", () => {
  it("renders an open card and clicking an option sends the formatted reply once", async () => {
    const { props, onSendReply } = renderList([open()]);
    await using _screen = await render(<DecisionCardList {...props} />);
    await vi.waitFor(() => {
      expect(buttonByText("Approve")).toBeDefined();
    });
    buttonByText("Approve")!.click();
    await vi.waitFor(() => {
      expect(onSendReply).toHaveBeenCalledTimes(1);
    });
    expect(onSendReply).toHaveBeenCalledWith("[card:c1] Approve");
    // caption present
    expect(document.body.textContent).toContain("does not grant tool permissions");
  });

  it("blocks double-click while a send is pending", async () => {
    let resolveSend: (() => void) | undefined;
    const pending = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { props } = renderList([open()], { onSendReply: pending });
    await using _screen = await render(<DecisionCardList {...props} />);
    await vi.waitFor(() => {
      expect(buttonByText("Approve")).toBeDefined();
    });
    buttonByText("Approve")!.click();
    buttonByText("Approve")!.click();
    buttonByText("Approve")!.click();
    await vi.waitFor(() => {
      expect(pending).toHaveBeenCalledTimes(1);
    });
    expect(buttonByText("Approve")!.disabled).toBe(true);
    resolveSend?.();
  });

  it("shows inline error plus Retry when sending fails", async () => {
    let calls = 0;
    const flaky = vi.fn().mockImplementation(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("boom")) : Promise.resolve();
    });
    const { props } = renderList([open()], { onSendReply: flaky });
    await using _screen = await render(<DecisionCardList {...props} />);
    await vi.waitFor(() => {
      expect(buttonByText("Approve")).toBeDefined();
    });
    buttonByText("Approve")!.click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("boom");
    });
    expect(buttonByText("Retry")).toBeDefined();
    // retry via the option button succeeds after dismissing the error
    buttonByText("Retry")!.click();
    buttonByText("Approve")!.click();
    await vi.waitFor(() => {
      expect(flaky).toHaveBeenCalledTimes(2);
    });
  });

  it("renders resolved states without active buttons", async () => {
    const states: Array<[ResolvedDecisionCard["resolution"], string]> = [
      [
        {
          status: "answered",
          optionId: "approve",
          replyText: "[card:c1] Approve",
          userMessageId: "u1",
        },
        "Answered:",
      ],
      [
        { status: "rejected", optionId: "deny", replyText: "[card:c1] Deny", userMessageId: "u1" },
        "Declined:",
      ],
      [{ status: "closed", reason: "outdated" }, "Closed"],
      [{ status: "superseded", byMessageId: "a2" }, "Replaced by a newer prompt"],
      [{ status: "unknown-truncated" }, "Load newer messages to confirm status"],
    ];
    for (const [resolution, expected] of states) {
      const { props, onSendReply } = renderList([resolved(resolution)]);
      await using screen = await render(<DecisionCardList {...props} />);
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(expected);
      });
      const approve = buttonByText("Approve");
      if (approve) {
        expect(approve.disabled).toBe(true);
      }
      expect(onSendReply).not.toHaveBeenCalled();
      await screen[Symbol.asyncDispose]();
    }
  });

  it("disables options when cannot reply", async () => {
    const { props } = renderList([open()], { canReply: false });
    await using _screen = await render(<DecisionCardList {...props} />);
    await vi.waitFor(() => {
      expect(buttonByText("Approve")).toBeDefined();
    });
    expect(buttonByText("Approve")!.disabled).toBe(true);
  });

  it("supports freeform replies when allowed", async () => {
    const { props, onSendReply } = renderList([open({ allowFreeform: true })]);
    await using _screen = await render(<DecisionCardList {...props} />);
    await vi.waitFor(() => {
      expect(document.querySelector("input")).not.toBeNull();
    });
    const input = document.querySelector("input")!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, "custom reply");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(buttonByText("Send")!.disabled).toBe(false);
    });
    buttonByText("Send")!.click();
    await vi.waitFor(() => {
      expect(onSendReply).toHaveBeenCalledWith("[card:c1] custom reply");
    });
  });
});
