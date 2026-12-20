import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProjectMemoryId,
  type ProjectContextApplyMemoryAuditInput,
  type ProjectContextRemoveMemoryInput,
  type ProjectContextSetMemoryStatusInput,
  type ProjectContextSnapshot,
  type ProjectMemoryAuditReport,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { projectContextEnvironment } from "~/state/projectContext";
import { render } from "../../../test/render";
import { ProjectContextPanel } from "./ProjectContextPanel";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-ctx-ui");
const FIXED_NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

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
    archivedAt: null,
    lastUsedAt: null,
    hitCount: NonNegativeInt.make(0),
    createdAt: IsoDateTime.make("2026-12-18T10:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-18T10:00:00.000Z"),
    ...overrides,
  };
}

function makeSnapshot(
  memories: ReadonlyArray<ProjectMemoryEntry>,
  overrides: Partial<ProjectContextSnapshot> = {},
): ProjectContextSnapshot {
  return {
    projectId: PROJECT_ID,
    instructions: "Always run targeted checks.",
    instructionsUpdatedAt: IsoDateTime.make("2026-12-18T10:00:00.000Z"),
    lastMemoryAuditAt: IsoDateTime.make("2026-12-18T10:00:00.000Z"),
    memories,
    libraryItems: [],
    ...overrides,
  };
}

describe("ProjectContextPanel progressive L0 pinning, archiving, and memory audit", () => {
  it("renders L0 pinned badge, L0 budget counter, and pin toggle controls", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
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

  it("disables L0 pin and audit controls when canOperate is false and translates in Chinese", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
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
    const auditButton = screen.getByRole("button", { name: "记忆体检" });
    await expect.element(auditButton).toBeDisabled();
  });

  it("shows cold/hot cues, bottom collapsible archived drawer with restore/delete, and checkbox-confirmed memory audit", async () => {
    const warmId = ProjectMemoryId.make("pmem_warm");
    const coldId = ProjectMemoryId.make("pmem_cold");
    const dupAId = ProjectMemoryId.make("pmem_dup_a");
    const dupBId = ProjectMemoryId.make("pmem_dup_b");
    const junkId = ProjectMemoryId.make("pmem_junk");
    const archivedId = ProjectMemoryId.make("pmem_archived_1");

    const statusCalls: Array<ProjectContextSetMemoryStatusInput> = [];
    const removeCalls: Array<ProjectContextRemoveMemoryInput> = [];
    const applyCalls: Array<ProjectContextApplyMemoryAuditInput> = [];

    const auditReport: ProjectMemoryAuditReport = {
      projectId: PROJECT_ID,
      generatedAt: IsoDateTime.make("2026-12-20T12:00:00.000Z"),
      mode: "rule_based",
      modelLabel: null,
      fallbackReason: "no_model_available",
      analyzedActiveCount: NonNegativeInt.make(5),
      suggestions: [
        {
          id: "audit_1",
          kind: "archive",
          memoryId: coldId,
          reason: "Cold L1 memory unused for 40 days.",
        },
        {
          id: "audit_2",
          kind: "merge",
          sourceMemoryIds: [dupAId, dupBId],
          mergedCategory: "convention",
          mergedTitle: "Unified PR workflow",
          mergedContent: "Open PR and run targeted checks before requesting review.",
          mergedPinned: false,
          reason: "Two overlapping workflow notes.",
        },
        {
          id: "audit_3",
          kind: "delete",
          memoryId: junkId,
          reason: "Empty placeholder note.",
        },
      ],
    };

    using _now = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
    using _setStatus = vi
      .spyOn(projectContextEnvironment.setMemoryStatus, "run")
      .mockImplementation((_registry, target) => {
        statusCalls.push(target.input);
        return Effect.succeed(makeMemory({ id: archivedId, status: "active" }));
      });
    using _removeMemory = vi
      .spyOn(projectContextEnvironment.removeMemory, "run")
      .mockImplementation((_registry, target) => {
        removeCalls.push(target.input);
        return Effect.succeed({ removed: true });
      });
    using _runAudit = vi
      .spyOn(projectContextEnvironment.runMemoryAudit, "run")
      .mockImplementation(() => Effect.succeed(auditReport));
    using _applyAudit = vi
      .spyOn(projectContextEnvironment.applyMemoryAudit, "run")
      .mockImplementation((_registry, target) => {
        applyCalls.push(target.input);
        return Effect.succeed({
          projectId: PROJECT_ID,
          archivedCount: NonNegativeInt.make(1),
          mergedCount: NonNegativeInt.make(1),
          deletedCount: NonNegativeInt.make(0),
          createdMemoryIds: [ProjectMemoryId.make("pmem_merged_new")],
          lastMemoryAuditAt: IsoDateTime.make("2026-12-20T12:00:00.000Z"),
        });
      });

    const memories: ReadonlyArray<ProjectMemoryEntry> = [
      makeMemory({
        id: warmId,
        title: "Hot architecture rule",
        content: "Keep Effect services pure.",
        hitCount: NonNegativeInt.make(3),
        lastUsedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
      }),
      makeMemory({
        id: coldId,
        title: "Legacy rollout note",
        content: "Old beta rollout flag.",
        hitCount: NonNegativeInt.make(0),
        updatedAt: IsoDateTime.make("2026-11-10T12:00:00.000Z"),
      }),
      makeMemory({
        id: dupAId,
        title: "PR check workflow A",
        content: "Run targeted tests before PR.",
      }),
      makeMemory({
        id: dupBId,
        title: "PR check workflow B",
        content: "Open PR before requesting review.",
      }),
      makeMemory({
        id: junkId,
        title: "temp scratch",
        content: "wip",
      }),
      makeMemory({
        id: archivedId,
        title: "Retired v1 rule",
        content: "Old v1 rule kept archived at 0 tokens.",
        status: "archived",
        archivedAt: IsoDateTime.make("2026-12-01T12:00:00.000Z"),
      }),
    ];

    await using screen = await render(
      <ProjectContextPanel
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot(memories, {
          lastMemoryAuditAt: IsoDateTime.make("2026-11-25T12:00:00.000Z"),
        })}
        isPending={false}
        error={null}
        canOperate
        onRefresh={vi.fn()}
      />,
    );

    // Cold/hot usage cues render cleanly on active cards.
    await expect.element(screen.getByTestId(`memory-usage-${warmId}`)).toHaveTextContent("3 hits");
    await expect
      .element(screen.getByTestId(`memory-usage-${coldId}`))
      .toHaveTextContent("Cold · unused 40d");

    // Non-invasive audit reminder appears when > 14 days since last audit.
    await expect.element(screen.getByTestId("memory-audit-reminder")).toBeVisible();

    // Archived drawer sits at the bottom and starts collapsed (0 tokens badge visible, archived body unmounted).
    await expect.element(screen.getByTestId("archived-memories-section")).toBeVisible();
    await expect.element(screen.getByText("0 tokens")).toBeVisible();
    await expect.element(screen.getByText("Retired v1 rule")).not.toBeInTheDocument();

    // Expanding archived drawer reveals Restore and confirmed Permanent Delete.
    await userEvent.click(screen.getByRole("button", { name: /Archived \(1\)/ }));
    await expect.element(screen.getByText("Retired v1 rule")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Restore memory" }));
    expect(statusCalls).toEqual([
      { projectId: PROJECT_ID, memoryId: archivedId, status: "active" },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Delete memory permanently" }));
    await expect.element(screen.getByText("Delete memory permanently?")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(removeCalls).toEqual([{ projectId: PROJECT_ID, memoryId: archivedId }]);

    // Run memory audit and verify rule-based fallback notice, Before/After merge preview, and selective checkbox apply.
    await userEvent.click(screen.getByRole("button", { name: "Memory audit" }));
    await expect.element(screen.getByTestId("memory-audit-panel")).toBeVisible();
    await expect.element(screen.getByText("Rule-based")).toBeVisible();
    await expect.element(screen.getByText("Unified PR workflow")).toBeVisible();
    await expect.element(screen.getByText("Before (sources to archive)")).toBeVisible();
    await expect.element(screen.getByText("After (consolidated memory)")).toBeVisible();

    // Archive + Merge start checked (2 of 3), while destructive Delete starts unchecked.
    await expect.element(screen.getByText("Selected 2 of 3")).toBeVisible();

    // Uncheck archive suggestion so only Merge is applied.
    await userEvent.click(screen.getByTestId("memory-audit-suggestion-audit_1"));
    await expect.element(screen.getByText("Selected 1 of 3")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Apply selected (1)" }));
    expect(applyCalls).toEqual([
      {
        projectId: PROJECT_ID,
        actions: [
          {
            kind: "merge",
            sourceMemoryIds: [dupAId, dupBId],
            category: "convention",
            title: "Unified PR workflow",
            content: "Open PR and run targeted checks before requesting review.",
            pinned: false,
          },
        ],
      },
    ]);
  });
});
