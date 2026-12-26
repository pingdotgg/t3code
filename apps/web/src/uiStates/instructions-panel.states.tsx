import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InstructionFileEntry } from "@t3tools/tasks-contracts/v1";
import { it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import InstructionsPanel from "@t3tools/tasks-web/instructions";
import { captureUiStateSheet, type UiState } from "./uiStateSheet";

const NOW_MS = Date.now();
const minsAgo = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();
const hoursAgo = (hours: number) => new Date(NOW_MS - hours * 3_600_000).toISOString();
const daysAgo = (days: number) => new Date(NOW_MS - days * 86_400_000).toISOString();

const FILES: ReadonlyArray<InstructionFileEntry> = [
  {
    id: "global:claude",
    scope: "global",
    category: "rule",
    agent: "claude",
    name: "CLAUDE.md",
    displayPath: "~/.claude/CLAUDE.md",
    exists: true,
    pinned: true,
    sizeBytes: 1131,
    updatedAt: minsAgo(42),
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
    exists: true,
    pinned: true,
    sizeBytes: 11,
    updatedAt: daysAgo(4),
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
    sizeBytes: 18415,
    updatedAt: hoursAgo(3),
  },
  {
    id: "project:.agents/skills/test-t3-app/SKILL.md",
    scope: "project",
    category: "skill",
    agent: "agents",
    name: "test-t3-app",
    displayPath: ".agents/skills/test-t3-app/SKILL.md",
    exists: true,
    pinned: false,
    sizeBytes: 3420,
    updatedAt: daysAgo(2),
  },
  {
    id: "project:.agents/skills/launch-video/SKILL.md",
    scope: "project",
    category: "skill",
    agent: "agents",
    name: "launch-video",
    displayPath: ".agents/skills/launch-video/SKILL.md",
    exists: true,
    pinned: false,
    sizeBytes: 2890,
    updatedAt: daysAgo(6),
  },
];

const CONTENTS = new Map<string, string>([
  [
    "global:claude",
    `# Universal Claude Rules\n\n- Push back hard on bad ideas before writing code.\n- Keep responses short, direct, and grounded in the actual codebase.\n- Never leave temporary debug logs behind.\n`,
  ],
  ["project:CLAUDE.md", "@AGENTS.md\n"],
  [
    "project:AGENTS.md",
    `# Cue\n\nCue is a minimal GUI for coding agents.\n\n## Taste\n\n- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.\n- Inferred types over annotations. \`any\` is the enemy.\n- No continuously repainting animations; they peg the GPU on high-refresh displays.\n`,
  ],
  [
    "project:.agents/skills/test-t3-app/SKILL.md",
    `---\nname: test-t3-app\ndescription: Verify Cue web and desktop UI against isolated state.\n---\n\n# Testing Cue\n\nRun the isolated dev server and walk the real user flow end to end.\n`,
  ],
]);

vi.mock("../../../../packages/tasks-web/src/environmentApi.ts", async () => {
  const { resolveTasksWebAccess } = await import("@t3tools/tasks-web/rpc");
  const access = resolveTasksWebAccess({ availability: "enabled" });
  return {
    useTasksWebAccess: () => access,
    readTasksWebClient: () => ({
      tasks: {
        listInstructionFiles: async () => ({
          workspaceRoot: "/repo/cue",
          isWorktree: true,
          files: FILES,
        }),
        readInstructionFile: async (input: { id: string }) => {
          const text = CONTENTS.get(input.id);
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
        writeInstructionFile: async (input: { id: string; contents: string }) => ({
          id: input.id,
          byteLength: input.contents.length,
          updatedAt: "2026-12-05T00:00:00.000Z",
        }),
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
            customInstructions: "## Rule 1: Push back hard.\nBe direct and concise.",
          },
        },
      ],
    ]),
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: {} })),
}));

const ENV = EnvironmentId.make("local");
const THREAD = ThreadId.make("thread-1");
const PROJECT = ProjectId.make("project-1");

const states: ReadonlyArray<UiState> = [
  {
    name: "narrow-overview",
    render: () => (
      <div className="h-[540px] w-[400px] overflow-hidden rounded-lg border border-border">
        <InstructionsPanel environmentId={ENV} threadId={THREAD} projectId={PROJECT} />
      </div>
    ),
    settle: async (root) => {
      await vi.waitFor(() => {
        if (!root.textContent?.includes("~/.claude/CLAUDE.md")) throw new Error("loading");
      });
    },
  },
  {
    name: "wide-split-editor",
    render: () => (
      <div className="h-[540px] w-[780px] overflow-hidden rounded-lg border border-border">
        <InstructionsPanel environmentId={ENV} threadId={THREAD} projectId={PROJECT} />
      </div>
    ),
    settle: async (root) => {
      await vi.waitFor(() => {
        if (!root.textContent?.includes("~/.claude/CLAUDE.md")) throw new Error("loading");
      });
      const agentsRow = [...root.querySelectorAll("button")].find(
        (btn) => btn.textContent?.includes("AGENTS.md") && !btn.textContent?.includes("~/.codex"),
      );
      if (agentsRow) await userEvent.click(agentsRow);
      await vi.waitFor(() => {
        if (!root.textContent?.includes("Complexity belongs at the adapter boundary")) {
          throw new Error("editor loading");
        }
      });
    },
  },
  {
    name: "missing-universal-slot",
    render: () => (
      <div className="h-[420px] w-[400px] overflow-hidden rounded-lg border border-border">
        <InstructionsPanel environmentId={ENV} threadId={THREAD} projectId={PROJECT} />
      </div>
    ),
    settle: async (root) => {
      await vi.waitFor(() => {
        if (!root.textContent?.includes("~/.codex/AGENTS.md")) throw new Error("loading");
      });
      const codexRow = [...root.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("~/.codex/AGENTS.md"),
      );
      if (codexRow) await userEvent.click(codexRow);
      await vi.waitFor(() => {
        if (!root.textContent?.includes("Create")) throw new Error("empty state loading");
      });
    },
  },
];

it("captures instructions panel states", async () => {
  await captureUiStateSheet("instructions-panel", [{ title: "Instructions panel", states }], {
    cellWidth: 800,
  });
});
