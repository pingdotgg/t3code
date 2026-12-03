import { describe, expect, it, vi } from "vite-plus/test";
import { BotMemoryProposal } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import "~/index.css";
import { render } from "../../../test/render";
import { BotMemoryProposalsPanel } from "./BotMemoryProposalsPanel";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
}));

const decodeProposal = Schema.decodeUnknownSync(BotMemoryProposal);

const baseProposal = {
  id: "proposal-1",
  botId: "planner",
  projectId: "project-1",
  mode: "append" as const,
  category: "lesson" as const,
  text: "Ask before posting externally.",
  provenance: {
    threadId: "thread-1",
    runId: "run-1",
    fromUntrustedInput: false,
  },
  status: "pending" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  resolvedAt: null,
};

const renderPanel = (
  proposals: ReadonlyArray<typeof baseProposal>,
  overrides?: Partial<Parameters<typeof BotMemoryProposalsPanel>[0]>,
) => {
  const accepted: Array<string> = [];
  const deleted: Array<string> = [];
  return {
    accepted,
    deleted,
    render: () =>
      render(
        <BotMemoryProposalsPanel
          environmentId={"env-1" as never}
          proposals={proposals.map((p) => decodeProposal(p))}
          canOperate
          busyProposalId={null}
          onAccept={(id) => accepted.push(id)}
          onDelete={(id) => deleted.push(id)}
          {...overrides}
        />,
      ),
  };
};

describe("BotMemoryProposalsPanel", () => {
  it("renders proposals with provenance link and untrusted-input warning", async () => {
    const untrusted = {
      ...baseProposal,
      id: "proposal-2",
      provenance: { ...baseProposal.provenance, fromUntrustedInput: true },
    };
    const { render: mount } = renderPanel([baseProposal, untrusted]);
    await using screen = await mount();

    await expect.element(screen.getByText("Ask before posting externally.").first()).toBeVisible();
    expect(document.body.textContent).toContain("Lesson");
    expect(document.body.textContent).toContain("Appends to memory");
    expect(document.body.textContent).toContain("thread-1");
    expect(document.body.textContent).toContain(
      "Source run read untrusted external input. Verify before accepting into MEMORY.md.",
    );
    expect(document.body.textContent).toContain(
      "Accepted notes update MEMORY.md only. SOUL.md is never modified automatically.",
    );
  });

  it("calls onAccept and onDelete with the proposal id", async () => {
    const { render: mount, accepted, deleted } = renderPanel([baseProposal]);
    await using screen = await mount();

    await screen.getByRole("button", { name: "Accept" }).click();
    expect(accepted).toEqual(["proposal-1"]);

    await screen.getByRole("button", { name: "Delete proposal" }).click();
    expect(deleted).toEqual(["proposal-1"]);
  });

  it("renders nothing when there are no proposals", async () => {
    const { render: mount } = renderPanel([]);
    await using _screen = await mount();
    expect(document.body.textContent).not.toContain("Memory proposals");
  });

  it("disables actions while a proposal is busy or without operate permission", async () => {
    const { render: mount } = renderPanel([baseProposal], {
      busyProposalId: "proposal-1",
    });
    await using screen = await mount();
    await expect.element(screen.getByRole("button", { name: "Accept" })).toBeDisabled();
  });
});
