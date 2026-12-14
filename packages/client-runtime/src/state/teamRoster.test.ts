import {
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { normalizeTeamMembers, resolveTeamRoster } from "./teamRoster.ts";

const codex: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.3-astra",
};
const claude: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
};
const gemini: ModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
};

describe("teamRoster (equal peers)", () => {
  it("deduplicates equal peers while preserving order", () => {
    expect(normalizeTeamMembers([codex, claude, codex, gemini])).toEqual([codex, claude, gemini]);
  });

  it("returns null for fewer than 2 equal peers and resolves live peer shells by threadId", () => {
    expect(
      resolveTeamRoster({
        teamMembers: [codex],
        teamPeers: [],
      }),
    ).toBeNull();

    const codexThreadId = ThreadId.make("peer-codex");
    const claudeThreadId = ThreadId.make("peer-claude");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [
        codexThreadId,
        {
          id: codexThreadId,
          status: "running",
          activityRunStatus: "running",
          pendingRuntimeRequest: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
      [
        claudeThreadId,
        {
          id: claudeThreadId,
          status: "completed",
          activityRunStatus: null,
          pendingRuntimeRequest: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
    ]);

    const roster = resolveTeamRoster({
      teamMembers: [codex, claude, gemini],
      teamPeers: [
        { modelSelection: codex, threadId: codexThreadId },
        { modelSelection: claude, threadId: claudeThreadId },
      ],
      threadShellsById: shells,
    });

    expect(roster).not.toBeNull();
    expect(roster?.activeCount).toBe(1);
    expect(roster?.completedCount).toBe(1);
    expect(roster?.idleCount).toBe(1);
    expect(roster?.members.map((m) => [m.selection.model, m.status, m.childThreadId])).toEqual([
      ["gpt-6.3-astra", "running", codexThreadId],
      ["claude-opus-5-5", "completed", claudeThreadId],
      ["gemini-4-neon", "idle", null],
    ]);
  });
});
