import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  buildPaletteGroups,
  NO_CAPABILITIES,
  type PaletteCapabilities,
  type PaletteInput,
} from "./paletteLogic.ts";
import { sidebarThreadOf, type SidebarProject } from "./sidebarLogic.ts";

const project = (id: string, title: string, workspaceRoot: string): SidebarProject => ({
  id: ProjectId.make(id),
  environmentId: memoryEnvironmentId,
  title,
  workspaceRoot,
  defaultProvider: null,
  defaultModel: null,
  ref: { environmentId: memoryEnvironmentId, projectId: ProjectId.make(id) },
});

const thread = (title: string) =>
  sidebarThreadOf({
    id: ThreadId.make(`thread-${title}`),
    environmentId: memoryEnvironmentId,
    projectId: ProjectId.make("app"),
    title,
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    updatedAt: "2026-12-01T12:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  });

const input = (overrides: Partial<PaletteInput> = {}): PaletteInput => ({
  activeThread: null,
  projects: [project("app", "App", "/work/app"), project("scratch", "Scratch", "/scratch")],
  threads: [],
  archivedThreads: [],
  theme: "dark",
  query: "",
  submenu: null,
  messageMatches: [],
  now: "2026-12-02T12:00:00.000Z",
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  ...overrides,
});

const capabilities = (overrides: Partial<PaletteCapabilities>): PaletteCapabilities => ({
  ...NO_CAPABILITIES,
  ...overrides,
});

const ids = (palette: PaletteInput) =>
  buildPaletteGroups(palette).flatMap((group) => group.items.map((item) => item.id));

describe("command palette rows", () => {
  it("offer only what the servers' configs allow, as apps/web gates them", () => {
    const before = ids(input());
    for (const gated of [
      "action:new-thread-without-project",
      "action:pull-requests",
      "action:issues",
      "action:workflows",
      "action:new-project",
    ]) {
      assert.notInclude(before, gated);
    }
    const after = ids(
      input({
        environments: [{ id: memoryEnvironmentId, label: "Local", primary: true }],
        capabilities: capabilities({
          pullRequests: true,
          issues: true,
          workflows: true,
          newProjects: [memoryEnvironmentId],
          scratchEnvironmentId: memoryEnvironmentId,
          scratchRoots: [{ environmentId: memoryEnvironmentId, root: "/scratch" }],
        }),
      }),
    );
    assert.includeMembers(after, [
      "action:new-thread-without-project",
      "action:pull-requests",
      "action:issues",
      "action:workflows",
      "action:new-project",
    ]);
  });

  it("list No project among the picker's projects, which take the jump keys", () => {
    const [projects] = buildPaletteGroups(
      input({
        submenu: "new-thread-in",
        capabilities: capabilities({
          scratchEnvironmentId: memoryEnvironmentId,
          scratchRoots: [{ environmentId: memoryEnvironmentId, root: "/scratch" }],
        }),
      }),
    );
    assert.deepStrictEqual(
      projects?.items.map((item) => [item.label, item.command]),
      [
        ["App", "thread.jump.1"],
        ["No project", "chat.newWithoutProject"],
      ],
    );
  });

  it("search everything when a submenu's query matches none of its options", () => {
    const groups = buildPaletteGroups(input({ submenu: "appearance", query: "usage" }));
    assert.include(
      groups.flatMap((group) => group.items.map((item) => item.id)),
      "action:usage",
    );
  });

  it("cap Actions at three rows once threads match too", () => {
    const groups = buildPaletteGroups(
      input({ query: "open", threads: [thread("Open the door"), thread("Open a window")] }),
    );
    const actions = groups.find((group) => group.id === "actions");
    assert.isAtMost(actions?.items.length ?? 0, 3);
    assert.isTrue(groups.some((group) => group.id === "threads"));
  });
});
