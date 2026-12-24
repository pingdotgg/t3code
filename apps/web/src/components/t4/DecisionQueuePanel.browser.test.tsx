import { type DecisionItem, DecisionItemId } from "@t3tools/contracts/decisionQueue";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DecisionQueuePanel } from "./DecisionQueuePanel";

const DECISIONS: ReadonlyArray<DecisionItem> = [
  {
    id: DecisionItemId.make("dec-1"),
    kind: "agent-reply-review",
    status: "pending",
    companyId: "acme",
    actorAgent: "muse-bot",
    sourceThreadId: null,
    targetKind: "agent-reply",
    targetId: "muse-bot",
    targetLabel: "Muse External Reply",
    summary: "Reply to customer inquiry",
    proposedAction: "Send held reply",
    payloadPreview: "Customer inquiry response preview",
    payloadHash: "1".repeat(64),
    privateContent: "Held reply text visible only to owner",
    decisionNote: null,
    decidedBy: null,
    createdAt: "2026-12-12T10:00:00.000Z",
    decidedAt: null,
    executedAt: null,
  },
  {
    id: DecisionItemId.make("dec-2"),
    kind: "channel-send",
    status: "pending",
    companyId: "beta",
    actorAgent: "comms-agent",
    sourceThreadId: null,
    targetKind: "channel",
    targetId: "email-ops",
    targetLabel: "ops@beta.io",
    summary: "Send partner newsletter",
    proposedAction: "Email 50 partners",
    payloadPreview: "Subject: Monthly update",
    payloadHash: "2".repeat(64),
    decisionNote: null,
    decidedBy: null,
    createdAt: "2026-12-12T09:00:00.000Z",
    decidedAt: null,
    executedAt: null,
  },
  {
    id: DecisionItemId.make("dec-3"),
    kind: "release-approval",
    status: "executed",
    companyId: "acme",
    actorAgent: "release-bot",
    sourceThreadId: null,
    targetKind: "release",
    targetId: "v2.0.0",
    targetLabel: "Production v2.0.0",
    summary: "Deploy v2.0.0",
    proposedAction: "Promote release",
    payloadPreview: "tag=v2.0.0",
    payloadHash: "3".repeat(64),
    decisionNote: "Approved for launch",
    decidedBy: "owner",
    createdAt: "2026-12-12T08:00:00.000Z",
    decidedAt: "2026-12-12T08:05:00.000Z",
    executedAt: "2026-12-12T08:06:00.000Z",
  },
];

describe("DecisionQueuePanel browser interactions", () => {
  it("renders privacy badges, payload previews, and submits Approve and Decline with notes", async () => {
    const onResolve = vi.fn();
    await using _screen = await render(
      <DecisionQueuePanel
        companyLabels={{ acme: "Acme Corp", beta: "Beta Labs" }}
        decisions={DECISIONS}
        onResolve={onResolve}
      />,
    );

    await expect.element(page.getByText("2 pending")).toBeVisible();
    await expect.element(page.getByText("Deploy v2.0.0")).not.toBeInTheDocument();

    const firstCard = page.getByRole("article", { name: "Reply to customer inquiry" });
    await expect.element(firstCard).toBeVisible();
    await expect.element(firstCard.getByText("Owner review · Private")).toBeVisible();
    await expect
      .element(firstCard.getByText("Held reply text visible only to owner"))
      .toBeVisible();

    const noteField = firstCard.getByRole("textbox", { name: "Decision note (optional)" });
    await userEvent.fill(noteField, "Looks good, ship it");
    await userEvent.click(firstCard.getByRole("button", { name: "Approve" }));

    expect(onResolve).toHaveBeenCalledWith({
      decisionId: "dec-1",
      resolution: "approved",
      decisionNote: "Looks good, ship it",
      expectedPayloadHash: "1".repeat(64),
    });

    const secondCard = page.getByRole("article", { name: "Send partner newsletter" });
    const secondNote = secondCard.getByRole("textbox", { name: "Decision note (optional)" });
    await userEvent.fill(secondNote, "Wait until Monday");
    await userEvent.click(secondCard.getByRole("button", { name: "Decline" }));

    expect(onResolve).toHaveBeenCalledWith({
      decisionId: "dec-2",
      resolution: "declined",
      decisionNote: "Wait until Monday",
      expectedPayloadHash: "2".repeat(64),
    });

    await userEvent.click(page.getByRole("button", { name: "Pending only" }));
    await expect.element(page.getByRole("article", { name: "Deploy v2.0.0" })).toBeVisible();
  });

  it("renders the empty state when no decisions are waiting", async () => {
    await using _screen = await render(<DecisionQueuePanel decisions={[]} onResolve={vi.fn()} />);
    await expect.element(page.getByText("No decisions waiting")).toBeVisible();
  });
});
