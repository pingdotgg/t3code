import {
  EnvironmentId,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ProjectMemoryId,
  type ProjectContextSnapshot,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectContextPanel } from "./ProjectContextPanel";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-ctx-ui");

function makeMemory(overrides: Partial<ProjectMemoryEntry> = {}): ProjectMemoryEntry {
  return {
    id: ProjectMemoryId.make("pmem_1"),
    projectId: PROJECT_ID,
    category: "convention",
    title: "Keep L0 concise",
    content: "Only pin short cross-task invariants.",
    status: "active",
    pinned: false,
    revision: PositiveInt.make(1),
    source: { kind: "user" },
    updatedBy: { kind: "user" },
    createdAt: IsoDateTime.make("2026-12-20T10:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-20T10:00:00.000Z"),
    ...overrides,
  };
}

function makeSnapshot(memories: ReadonlyArray<ProjectMemoryEntry>): ProjectContextSnapshot {
  return {
    projectId: PROJECT_ID,
    instructions: "Always run targeted checks.",
    instructionsUpdatedAt: IsoDateTime.make("2026-12-20T10:00:00.000Z"),
    memories,
    libraryItems: [],
  };
}

describe("ProjectContextPanel progressive L0 pinning", () => {
  it("renders L0 pinned badge, L0 budget counter, and pin toggle controls", async () => {
    const pinnedEntry = makeMemory({
      id: ProjectMemoryId.make("pmem_pinned"),
      title: "Hard safety rule",
      content: "Never touch live userdata.",
      pinned: true,
    });
    const unpinnedEntry = makeMemory({
      id: ProjectMemoryId.make("pmem_unpinned"),
      title: "Background context",
      content: "Longer background context loaded at L1 index.",
      pinned: false,
    });

    await using screen = await render(
      <ProjectContextPanel
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot([pinnedEntry, unpinnedEntry])}
        isPending={false}
        error={null}
        canOperate
        onRefresh={vi.fn()}
      />,
    );

    await expect.element(screen.getByText("L0: 1")).toBeVisible();
    await expect.element(screen.getByText("L0 Pinned")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Unpin memory from L0 context" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "Pin memory to L0 context" }))
      .toHaveAttribute("aria-pressed", "false");

    // Editor form exposes the L0 pin toggle.
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    const editorPinToggle = screen.getByRole("button", { name: "Pin to L0" });
    await expect.element(editorPinToggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(editorPinToggle);
    await expect
      .element(screen.getByRole("button", { name: "Pinned to L0" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("disables L0 pin controls when canOperate is false and translates in Chinese", async () => {
    const unpinnedEntry = makeMemory({
      id: ProjectMemoryId.make("pmem_zh"),
      title: "规则条目",
      pinned: false,
    });

    await using screen = await render(
      <ProjectContextPanel
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot([unpinnedEntry])}
        isPending={false}
        error={null}
        canOperate={false}
        onRefresh={vi.fn()}
      />,
      { locale: "zh" },
    );

    const pinButton = screen.getByRole("button", { name: "置顶记忆到 L0 常驻上下文" });
    await expect.element(pinButton).toBeDisabled();
  });
});
