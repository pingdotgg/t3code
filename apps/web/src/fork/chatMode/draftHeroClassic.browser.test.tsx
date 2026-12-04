import { EnvironmentId, ProjectId, TRIAGE_PROMPT_FILE_NAME } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DraftHeroHeadline } from "~/components/chat/DraftHeroHeadline";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useScratchProject } from "~/hooks/useScratchProject";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import type { Project } from "~/types";
import { render } from "../../../test/render";
import { isClassicDraft, setClassicDraft } from "./classicDraft";

vi.mock("~/state/entities", { spy: true });
vi.mock("~/state/environments", { spy: true });
vi.mock("~/hooks/useScratchProject", { spy: true });
vi.mock("~/hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => vi.fn().mockResolvedValue(null),
}));
vi.mock("~/hooks/useProjectGroupUpdate", () => ({
  useProjectPin: () => ({ canPinProjectGroup: () => false, toggleProjectGroupPin: vi.fn() }),
}));

const ENV_ID = EnvironmentId.make("env-b2");
const SCRATCH_ROOT = "/workspace/.scratch";

describe("DraftHeroHeadline Classic toggle reachability (B2)", () => {
  it("lets zero-project drafts open the menu to toggle Classic mode and display the Classic hint", async () => {
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useEnvironments).mockReturnValue({ environments: [] } as never);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV_ID);
    vi.mocked(useScratchProject).mockReturnValue({
      scratchEnvironmentId: () => null,
      scratchWorkspaceRootFor: () => null,
      openScratchProject: vi.fn().mockResolvedValue(null),
      startScratchThread: vi.fn().mockResolvedValue(undefined),
    });

    const draftId = DraftId.make("draft-b2-zero-projects");
    setClassicDraft(draftId, false);
    using _cleanup = { [Symbol.dispose]: () => setClassicDraft(draftId, false) };

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <DraftHeroHeadline draftId={draftId} activeProjectRef={null} activeProjectTitle={null} />
      </AppAtomRegistryProvider>,
    );

    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger).not.toBeNull();
    await userEvent.click(page.elementLocator(trigger!));
    await userEvent.click(page.getByRole("option", { name: "Classic thread" }));

    await expect.element(page.getByText("Classic", { exact: true })).toBeVisible();
    expect(isClassicDraft(draftId)).toBe(true);
  });

  it("lets triage scratch drafts toggle Classic mode and display the Classic hint", async () => {
    const scratchProject: Project = {
      id: ProjectId.make("project-scratch"),
      environmentId: ENV_ID,
      title: "Scratch",
      workspaceRoot: SCRATCH_ROOT,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    vi.mocked(useProjects).mockReturnValue([scratchProject]);
    vi.mocked(useEnvironments).mockReturnValue({
      environments: [
        {
          environmentId: ENV_ID,
          label: "Local machine",
          serverConfig: {
            environment: {
              serverVersion: "1.0.0",
              platform: { machine: "linux" },
            },
          },
        },
      ],
    } as never);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV_ID);
    vi.mocked(useScratchProject).mockReturnValue({
      scratchEnvironmentId: () => ENV_ID,
      scratchWorkspaceRootFor: () => SCRATCH_ROOT,
      openScratchProject: vi.fn().mockResolvedValue(scratchProject),
      startScratchThread: vi.fn().mockResolvedValue(undefined),
    });

    const draftId = DraftId.make("draft-b2-triage");
    setClassicDraft(draftId, false);
    useComposerDraftStore
      .getState()
      .setPrompt(
        draftId,
        `Read [${TRIAGE_PROMPT_FILE_NAME}](/tmp/triage/1/${TRIAGE_PROMPT_FILE_NAME}) and follow it. `,
      );
    using _cleanup = {
      [Symbol.dispose]: () => {
        setClassicDraft(draftId, false);
        useComposerDraftStore.getState().clearDraftThread(draftId);
      },
    };

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <DraftHeroHeadline
          draftId={draftId}
          activeProjectRef={{ environmentId: ENV_ID, projectId: scratchProject.id }}
          activeProjectTitle={scratchProject.title}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("What went wrong?")).toBeVisible();
    const toggleButton = page.getByRole("button", { name: "Classic thread" });
    await expect.element(toggleButton).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggleButton);

    await expect.element(toggleButton).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("Classic", { exact: true })).toBeVisible();
    expect(isClassicDraft(draftId)).toBe(true);
  });
});
