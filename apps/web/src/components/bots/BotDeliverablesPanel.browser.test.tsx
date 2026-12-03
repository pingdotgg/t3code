import { describe, expect, it } from "vite-plus/test";
import { BotDeliverable } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import "~/index.css";
import { render } from "../../../test/render";
import { BotDeliverablesPanel } from "./BotDeliverablesPanel";

const decodeDeliverable = Schema.decodeUnknownSync(BotDeliverable);

const baseDeliverable = {
  id: "del-1",
  logicalKey: "triage-report",
  projectId: "project-1",
  title: "Weekly triage",
  version: 2,
  provenance: { botId: "planner", threadId: "thread-1" },
  items: [
    { id: "item-1", kind: "report", label: "Summary", reference: "reports/triage.md" },
    { id: "item-2", kind: "file", label: "Notes", reference: "notes/out.md" },
    {
      id: "item-3",
      kind: "draft_pr",
      label: "Fix",
      reference: "https://example.com/pr/1",
    },
    { id: "item-4", kind: "test_result", label: "Suite", reference: "run-1", passed: false },
  ],
  visibility: "project",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const renderPanel = (overrides?: Partial<Parameters<typeof BotDeliverablesPanel>[0]>) => {
  const published: Array<string> = [];
  const revoked: Array<string> = [];
  return {
    published,
    revoked,
    render: () =>
      render(
        <BotDeliverablesPanel
          environmentId={"env-1" as never}
          deliverables={[decodeDeliverable(baseDeliverable)]}
          canOperate
          busyId={null}
          kindFilter="all"
          onKindFilterChange={() => undefined}
          onPublish={(id) => published.push(id)}
          onRevoke={(id) => revoked.push(id)}
          {...overrides}
        />,
      ),
  };
};

describe("BotDeliverablesPanel", () => {
  it("renders the card with version, provenance link and item kinds", async () => {
    const { render: mount } = renderPanel();
    await using screen = await mount();

    await expect.element(screen.getByText("Weekly triage")).toBeVisible();
    expect(document.body.textContent).toContain("v2");
    expect(document.body.textContent).toContain("Project only");
    expect(document.body.textContent).toContain("Report");
    expect(document.body.textContent).toContain("File");
    expect(document.body.textContent).toContain("Draft PR");
    expect(document.body.textContent).toContain("Test result");
    expect(document.body.textContent).toContain("Failed");
    expect(document.body.textContent).toContain("Source thread thread-1");
  });

  it("invokes onPublish for project-only deliverables and onRevoke for signed links", async () => {
    const { render: mount, published } = renderPanel();
    await using screen = await mount();
    await screen.getByRole("button", { name: "Create signed link" }).click();
    expect(published).toEqual(["del-1"]);

    const signed = decodeDeliverable({
      ...baseDeliverable,
      visibility: "signed_link",
      signedToken: "token",
      signedExpiresAt: "2026-01-01T01:00:00.000Z",
    });
    const { render: mountSigned, revoked } = renderPanel({ deliverables: [signed] });
    await using screen2 = await mountSigned();
    await screen2.getByRole("button", { name: "Revoke link" }).click();
    expect(revoked).toEqual(["del-1"]);
  });

  it("filters items by kind", async () => {
    const reportsOnly = decodeDeliverable({
      ...baseDeliverable,
      id: "del-2",
      items: [{ id: "item-9", kind: "report", label: "Only report", reference: "r.md" }],
    });
    const { render: mount } = renderPanel({
      deliverables: [decodeDeliverable(baseDeliverable), reportsOnly],
      kindFilter: "report",
    });
    await using screen = await mount();
    await expect.element(screen.getByText("Only report")).toBeVisible();
  });
});
