import { describe, expect, it } from "vite-plus/test";
import { SavedProcedureRecord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import "~/index.css";
import { render } from "../../../test/render";
import { BotProceduresPanel, type ProcedureSaveDraft } from "./BotProceduresPanel";

const decodeRecord = Schema.decodeUnknownSync(SavedProcedureRecord);

const skillRecord = decodeRecord({
  id: "proc-1",
  botId: "dev",
  projectId: "project-1",
  kind: "skill",
  name: "release-checklist",
  description: "Verify a release end to end",
  sourceThreadId: "thread-1",
  inputs: ["version"],
  criteria: ["All gates pass"],
  stepsMarkdown: "1. Run the gates",
  skillName: "release-checklist",
  status: "saved",
  createdAt: "2026-01-01T00:00:00.000Z",
  undoneAt: null,
});

const routineRecord = decodeRecord({
  id: "proc-2",
  botId: "dev",
  projectId: "project-1",
  kind: "routine",
  name: "weekly-digest",
  description: "Write the weekly digest",
  sourceThreadId: "thread-1",
  inputs: [],
  criteria: [],
  stepsMarkdown: "1. Collect notes",
  scheduledTaskId: "task-1",
  status: "saved",
  createdAt: "2026-01-01T00:00:00.000Z",
  undoneAt: null,
});

const renderPanel = (overrides?: Partial<Parameters<typeof BotProceduresPanel>[0]>) => {
  const undone: Array<string> = [];
  const saved: Array<ProcedureSaveDraft> = [];
  return {
    undone,
    saved,
    render: () =>
      render(
        <BotProceduresPanel
          environmentId={"env-1" as never}
          procedures={[skillRecord, routineRecord]}
          bots={[{ id: "dev", name: "Dev" }]}
          shells={[
            {
              id: "thread-9",
              title: "Digest drafting thread",
              tags: ["bot:dev"],
            } as never,
            {
              id: "thread-foreign",
              title: "Someone else's thread",
              tags: ["bot:other"],
            } as never,
          ]}
          canOperate
          busyId={null}
          onUndo={(id) => undone.push(id)}
          onSave={(draft) => saved.push(draft)}
          {...overrides}
        />,
      ),
  };
};

describe("BotProceduresPanel", () => {
  it("renders skill and routine records with source links and badges", async () => {
    const { render: mount } = renderPanel();
    await using screen = await mount();

    await expect.element(screen.getByText("release-checklist").first()).toBeVisible();
    expect(document.body.textContent).toContain("Skill");
    expect(document.body.textContent).toContain("Routine");
    expect(document.body.textContent).toContain("Disabled draft");
    expect(document.body.textContent).toContain("Source thread thread-1");
  });

  it("invokes onUndo with the procedure id", async () => {
    const { render: mount, undone } = renderPanel();
    await using screen = await mount();
    await screen.getByRole("button", { name: "Undo" }).first().click();
    expect(undone).toEqual(["proc-1"]);
  });

  it("submits the save form through onSave", async () => {
    const { render: mount, saved } = renderPanel();
    await using screen = await mount();

    await screen.getByRole("button", { name: "Save run as procedure" }).click();
    await screen.getByLabelText(/Bot/).selectOptions(["dev"]);
    await screen.getByLabelText(/Name/).fill("weekly-digest");
    await screen.getByLabelText(/Description/).fill("Write the weekly digest");
    // The picker only offers the chosen bot's own threads, never free text.
    const threadSelect = screen.getByLabelText(/Source thread/);
    await expect.element(threadSelect).not.toHaveTextContent("Someone else's thread");
    await threadSelect.selectOptions(["thread-9"]);
    await screen.getByLabelText(/Steps/).fill("1. Collect notes");
    await screen.getByRole("button", { name: "Save procedure" }).click();

    expect(saved).toHaveLength(1);
    expect(saved[0]?.botId).toBe("dev");
    expect(saved[0]?.name).toBe("weekly-digest");
    expect(saved[0]?.kind).toBe("skill");
    expect(saved[0]?.sourceThreadId).toBe("thread-9");
  });
});
