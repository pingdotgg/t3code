import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";

import { m } from "../../i18n/messages.ts";
import {
  changeDraftProject,
  createDraft,
  hasScheduledTaskDraftChanges,
  moveDraftToThread,
  resolveWorktreeBranchLabel,
  scheduledTaskDefaultModel,
  unbindDraftFromThread,
} from "./scheduledTaskDraft.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread1 = ThreadId.make("thread-1");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

describe("scheduledTaskDraft", () => {
  it("defaults new drafts to a new worktree starting from origin in full-access mode", () => {
    const draft = createDraft(projectA, selection);
    expect(draft.workspace).toBe("worktree");
    expect(draft.startFromOrigin).toBe(true);
    expect(draft.threadMode).toBe("new_thread");
    expect(draft.runtimeMode).toBe("full-access");
  });

  it("binds a thread and switches new_thread mode to continue", () => {
    const draft = createDraft(projectA, selection);
    const bound = moveDraftToThread(draft, { id: thread1, projectId: projectB });
    expect(bound.threadId).toBe(thread1);
    expect(bound.projectId).toBe(projectB);
    expect(bound.threadMode).toBe("continue");
  });

  it("unbinds a thread and moves root checkouts back to a fresh worktree", () => {
    const bound = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      workspace: "root" as const,
      startFromOrigin: false,
    };
    const unbound = unbindDraftFromThread(bound);
    expect(unbound.threadId).toBeNull();
    expect(unbound.workspace).toBe("worktree");
    expect(unbound.startFromOrigin).toBe(true);
  });

  it("clears branch, checkout path, and thread when changing projects", () => {
    const draft = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      baseRef: "develop",
      checkoutPath: "/repo/wt",
    };
    const changed = changeDraftProject(draft, projectB);
    expect(changed.projectId).toBe(projectB);
    expect(changed.threadId).toBeNull();
    expect(changed.baseRef).toBe("");
    expect(changed.checkoutPath).toBe("");
  });

  it("keeps a default model saved as the alias of the provider's default", () => {
    const antigravity = ProviderInstanceId.make("antigravity");
    const saved = {
      instanceId: antigravity,
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "thought_level", value: "high" }],
    };
    const config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved,
        providerInstances: { [antigravity]: { driver: "antigravity", enabled: true } },
      },
      providers: [
        {
          instanceId: antigravity,
          driver: "antigravity",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gemini-3.8-flash", name: "Flash", isCustom: false, capabilities: null },
            {
              slug: "gemini-4-carbon",
              name: "Carbon",
              isCustom: false,
              isDefault: true,
              aliases: [ANTIGRAVITY_DEFAULT_MODEL],
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(config, null)).toEqual(saved);
  });

  it("skips a saved default whose provider is signed out", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: claude, model: "claude-opus" },
      },
      providers: [
        {
          instanceId: claude,
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          auth: { status: "unauthenticated" },
          models: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
        },
        {
          instanceId: selection.instanceId,
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: selection.model,
              name: "GPT",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(config, null)).toEqual(selection);
  });

  it("detects draft changes accurately", () => {
    const initial = createDraft(projectA, selection);
    expect(hasScheduledTaskDraftChanges(initial, { ...initial })).toBe(false);
    expect(
      hasScheduledTaskDraftChanges(initial, { ...initial, runtimeMode: "approval-required" }),
    ).toBe(true);
  });

  it("formats worktree base branch labels with origin suffix", () => {
    expect(resolveWorktreeBranchLabel({ branchName: "main", startFromOrigin: false }, m)).toBe(
      "main",
    );
    expect(resolveWorktreeBranchLabel({ branchName: "main", startFromOrigin: true }, m)).toContain(
      "main",
    );
  });
});
