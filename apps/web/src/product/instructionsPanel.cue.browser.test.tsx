import "~/index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InstructionFileEntry } from "@t3tools/tasks-contracts/v1";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import InstructionsPanel from "@t3tools/tasks-web/instructions";
import { render } from "../../test/render";

const mockFiles: InstructionFileEntry[] = [
  {
    id: "global:claude",
    scope: "global",
    category: "rule",
    agent: "claude",
    name: "CLAUDE.md",
    displayPath: "~/.claude/CLAUDE.md",
    exists: true,
    pinned: true,
    sizeBytes: 512,
    updatedAt: "2026-12-05T00:00:00.000Z",
  },
  {
    id: "global:codex",
    scope: "global",
    category: "rule",
    agent: "codex",
    name: "AGENTS.md",
    displayPath: "~/.codex/AGENTS.md",
    exists: false,
    pinned: true,
    sizeBytes: null,
    updatedAt: null,
  },
  {
    id: "project:CLAUDE.md",
    scope: "project",
    category: "rule",
    agent: "claude",
    name: "CLAUDE.md",
    displayPath: "CLAUDE.md",
    exists: false,
    pinned: true,
    sizeBytes: null,
    updatedAt: null,
  },
  {
    id: "project:AGENTS.md",
    scope: "project",
    category: "rule",
    agent: "agents",
    name: "AGENTS.md",
    displayPath: "AGENTS.md",
    exists: true,
    pinned: true,
    sizeBytes: 2048,
    updatedAt: "2026-12-05T00:00:00.000Z",
  },
];

const state = vi.hoisted(() => {
  const contents = new Map<string, string>([
    ["global:claude", "# Universal Claude\nBe concise."],
    ["project:AGENTS.md", "# Repo Agents\nRun tests."],
  ]);
  const writes: Array<{ id: string; contents: string }> = [];
  return { contents, writes };
});

vi.mock("../../../../packages/tasks-web/src/environmentApi.ts", async () => {
  const { resolveTasksWebAccess } = await import("@t3tools/tasks-web/rpc");
  const access = resolveTasksWebAccess({ availability: "enabled" });
  return {
    useTasksWebAccess: () => access,
    readTasksWebClient: () => ({
      tasks: {
        listInstructionFiles: async () => ({
          workspaceRoot: "/repo/cue",
          isWorktree: false,
          files: mockFiles,
        }),
        readInstructionFile: async (input: { id: string }) => {
          const text = state.contents.get(input.id);
          return text !== undefined
            ? {
                id: input.id,
                exists: true,
                contents: text,
                byteLength: text.length,
                truncated: false,
                updatedAt: "2026-12-05T00:00:00.000Z",
              }
            : {
                id: input.id,
                exists: false,
                contents: "",
                byteLength: 0,
                truncated: false,
                updatedAt: null,
              };
        },
        writeInstructionFile: async (input: { id: string; contents: string }) => {
          state.writes.push({ id: input.id, contents: input.contents });
          state.contents.set(input.id, input.contents);
          return {
            id: input.id,
            byteLength: input.contents.length,
            updatedAt: "2026-12-05T00:01:00.000Z",
          };
        },
      },
    }),
  };
});

vi.mock("../state/entities", () => ({
  useProjects: () => [
    {
      environmentId: "local",
      id: "project-1",
      title: "cue",
      workspaceRoot: "/repo/cue",
    },
  ],
  useServerConfigs: () =>
    new Map([
      [
        "local",
        {
          settings: {
            customInstructions: "Push back hard.",
          },
        },
      ],
    ]),
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: {} })),
}));

function resetMockState() {
  state.writes.length = 0;
  state.contents.set("global:claude", "# Universal Claude\nBe concise.");
  state.contents.set("project:AGENTS.md", "# Repo Agents\nRun tests.");
  state.contents.delete("global:codex");
}

describe("InstructionsPanel", () => {
  it("shows universal and project instruction status at a glance and saves raw edits", async () => {
    resetMockState();
    await using screen = await render(
      <div className="h-[640px] w-[420px]">
        <InstructionsPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread-1")}
          projectId={ProjectId.make("project-1")}
        />
      </div>,
    );

    await expect.element(screen.getByText("~/.claude/CLAUDE.md")).toBeVisible();
    await expect.element(screen.getByText("~/.codex/AGENTS.md")).toBeVisible();
    await expect.element(screen.getByText("All chats")).toBeVisible();

    const projectAgentsRow = screen.getByRole("button", { name: /^AGENTS\.md\s+2\.0 KB/ });
    await userEvent.click(projectAgentsRow);

    await userEvent.click(screen.getByRole("tab", { name: "Raw" }));
    const textarea = screen.getByRole("textbox", { name: "AGENTS.md" });
    await expect.element(textarea).toHaveValue("# Repo Agents\nRun tests.");

    await userEvent.clear(textarea);
    await userEvent.type(textarea, "# Repo Agents\nRun tests and lint.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await expect
      .poll(() => state.writes)
      .toEqual([{ id: "project:AGENTS.md", contents: "# Repo Agents\nRun tests and lint." }]);
  });

  it("offers one-click creation for a missing universal slot", async () => {
    resetMockState();
    await using _screen = await render(
      <div className="h-[640px] w-[420px]">
        <InstructionsPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread-1")}
          projectId={ProjectId.make("project-1")}
        />
      </div>,
    );

    await expect.element(page.getByText("~/.codex/AGENTS.md")).toBeVisible();
    await userEvent.click(page.getByText("~/.codex/AGENTS.md"));
    await expect.element(page.getByText("No AGENTS.md yet")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Create AGENTS.md" }));
    await userEvent.click(page.getByRole("tab", { name: "Raw" }));
    const textarea = page.getByRole("textbox", { name: "AGENTS.md" });
    await userEvent.type(textarea, "# Global Codex rules");
    await userEvent.click(page.getByRole("button", { name: "Save" }));

    await expect
      .poll(() => state.writes)
      .toEqual([{ id: "global:codex", contents: "# Global Codex rules" }]);
  });
});
