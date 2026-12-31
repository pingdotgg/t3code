import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_TEAM_MEMBERS,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";
import {
  roomActions,
  roomLaunchError,
  roomOptionMember,
  roomFromThread,
  toggleRoomMember,
  roomUnavailable,
  type RoomSettings,
  normalizeTeamMembers,
  promoteTeamDriver,
  resolveTeamRoster,
} from "./teamRoster.ts";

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

describe("teamRoster (equal peers & turns roles)", () => {
  it("blocks partial, unavailable or duplicate destination rosters and permits clearing a stranded draft", () => {
    const room = roomFromThread({ teamMembers: [codex, claude, gemini] })!;
    const catalog = room.teamMembers.map((selection) => ({ selection }));
    const caps = { threadTeams: true };
    expect(roomLaunchError(room, caps, catalog, mSource)).toBeNull();
    expect(roomLaunchError(room, caps, catalog.slice(1), mSource)).toContain(codex.model);
    expect(
      roomLaunchError({ ...room, teamMembers: [claude, claude] }, caps, catalog, mSource),
    ).not.toBeNull();
    let saved: RoomSettings | undefined = room;
    const actions = roomActions({
      saved,
      editing: undefined,
      primary: null,
      teams: false,
      turns: false,
      optionMember: undefined,
      selectOptions: () => {},
      edit: () => {},
      apply: (next) => {
        saved = next;
      },
      m: mSource,
    });
    expect(actions.map((action) => action.label)).toEqual(["Solo"]);
    actions[0]!.press();
    expect(saved).toBeUndefined();
    expect(roomOptionMember(room, "claudeAgent:" + claude.model)).toBe(claude);
  });
  it("stages a driver change without mutating the saved room and preserves an unlimited turn limit", () => {
    const saved = roomFromThread({
      teamMembers: [codex, claude, gemini],
      teamMode: "turns",
      teamMaxTurns: 0,
    })!;
    const edits: RoomSettings[] = [];
    const actions = roomActions({
      primary: codex,
      teams: true,
      optionMember: codex,
      selectOptions: () => {},
      editing: undefined,
      saved,
      turns: true,
      edit: (room) => edits.push(room),
      apply: () => {},
      m: mSource,
    });
    actions.find((action) => action.label === "Switch driver")!.press();
    expect(edits[0]).toEqual({ ...saved, teamMembers: [claude, gemini, codex] });
    actions.find((action) => action.label === "Driver timer Off")!.press();
    expect(edits[1]).toEqual({ ...saved, teamDriverMinutes: 2 });
    expect(saved.teamMembers[0]).toBe(codex);
    expect(toggleRoomMember(edits[0]!, gemini).teamMembers).toEqual([claude, codex]);
    expect(roomUnavailable(saved, { threadTeams: true }, mSource)).not.toBeNull();
    expect(
      roomUnavailable(saved, { threadTeams: true, threadTeamTurns: true }, mSource),
    ).toBeNull();
  });
  it("deduplicates peers while preserving order and enforces MAX_TEAM_MEMBERS", () => {
    expect(normalizeTeamMembers([codex, claude, codex, gemini])).toEqual([codex, claude, gemini]);
    const many = Array.from({ length: MAX_TEAM_MEMBERS + 3 }, (_, i) => ({
      instanceId: ProviderInstanceId.make(`p${i}`),
      model: `m${i}`,
    }));
    expect(normalizeTeamMembers(many)).toHaveLength(MAX_TEAM_MEMBERS);
  });

  it("promotes or swaps the Turns driver cleanly", () => {
    expect(promoteTeamDriver([codex, claude, gemini], gemini)).toEqual([gemini, codex, claude]);
    expect(promoteTeamDriver([codex, claude, gemini])).toEqual([claude, codex, gemini]);
  });

  it("returns null for fewer than 2 peers and resolves live peer shells & Turns roles", () => {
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
      teamMode: "turns",
      teamPeers: [
        { modelSelection: codex, threadId: codexThreadId },
        { modelSelection: claude, threadId: claudeThreadId },
      ],
      threadShellsById: shells,
    });

    expect(roster).not.toBeNull();
    expect(roster?.mode).toBe("turns");
    expect(roster?.activeCount).toBe(1);
    expect(roster?.completedCount).toBe(1);
    expect(roster?.idleCount).toBe(1);
    expect(
      roster?.members.map((m) => [m.selection.model, m.role, m.status, m.childThreadId]),
    ).toEqual([
      ["gpt-6.3-astra", "driver", "running", codexThreadId],
      ["claude-opus-5-5", "reviewer", "completed", claudeThreadId],
      ["gemini-4-neon", "reviewer", "idle", null],
    ]);
  });
});
