import { describe, expect, it, vi } from "vite-plus/test";
import type { Bot, EnvironmentId, Team } from "@t3tools/contracts";

import "~/index.css";
import { render } from "../../../test/render";
import { PipelineEditorDialog } from "./PipelineEditorDialog";
import { Dialog, DialogPopup } from "../ui/dialog";

const flag = { enabled: false };

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: (_environmentId: unknown, selector?: (settings: unknown) => unknown) =>
    selector === undefined ? {} : selector({ botVerificationEvidenceEnabled: flag.enabled }),
}));

const team = {
  id: "team-1",
  name: "Build",
  memberBotIds: ["bot-a", "bot-b"],
} as unknown as Team;

const member = (id: string, name: string) =>
  ({
    id,
    name,
    enabled: true,
  }) as unknown as Bot;

const members = [member("bot-a", "Worker"), member("bot-b", "Checker")];

const renderDialog = () =>
  render(
    <Dialog open>
      <DialogPopup>
        <PipelineEditorDialog
          environmentId={"env-1" as unknown as EnvironmentId}
          team={team}
          pipeline={null}
          members={members}
          onClose={() => {}}
        />
      </DialogPopup>
    </Dialog>,
  );

describe("PipelineEditorDialog verification template", () => {
  it("hides the template button while the labs flag is off", async () => {
    flag.enabled = false;
    await using _screen = await renderDialog();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Stages");
    });
    expect(document.body.textContent).not.toContain("Use Verification with Evidence template");
  });

  it("fills the two-stage verification draft when the template is used", async () => {
    flag.enabled = true;
    await using screen = await renderDialog();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Use Verification with Evidence template");
    });
    const button = screen.getByRole("button", {
      name: "Use Verification with Evidence template",
    });
    await button.click();
    await vi.waitFor(() => {
      const nameInput = document.querySelector<HTMLInputElement>("#pipeline-name");
      expect(nameInput?.value).toBe("Verified work");
    });
    const stageNames = Array.from(document.querySelectorAll<HTMLInputElement>("input")).map(
      (input) => input.value,
    );
    expect(stageNames).toContain("Work");
    expect(stageNames).toContain("Verify");
  });
});
