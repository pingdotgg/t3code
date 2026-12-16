import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";

import {
  botDraftToRecordInput,
  botMachineChoices,
  botPlacementForm,
  botPlacementFromForm,
  botPlacementNote,
  botProviderSupport,
  botsCeilingSignature,
  botsListRefreshSignature,
  botsUnsupportedByServer,
  briefServers,
  defaultRoomPrompt,
  draftFromBotRecord,
  emptyBotDraft,
  isStaleBotSave,
  morningBriefDraft,
  roomScheduleTitle,
} from "./bots.ts";

describe("client-runtime bots helpers", () => {
  it("classifies Codex as refused, Antigravity as uncapped, and Claude/Invincible-Agent as ceiling-capable", () => {
    const codex = botProviderSupport({
      driver: "codex",
      instanceId: ProviderInstanceId.make("codex"),
    });
    expect(codex.supported).toBe(false);
    expect(codex.reason).toMatch(/Codex/i);

    const agy = botProviderSupport({
      driver: "antigravity",
      instanceId: ProviderInstanceId.make("antigravity"),
    });
    expect(agy.supported).toBe(true);
    expect(agy.holdsCeiling).toBe(false);
    expect(agy.note).toMatch(/per-task/i);
    expect(agy.note).toMatch(/Google sign-in/i);

    const claude = botProviderSupport({
      driver: "claudeAgent",
      instanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(claude.supported).toBe(true);
    expect(claude.holdsCeiling).toBe(true);
    expect(claude.note).toBeNull();

    const invAgent = botProviderSupport({
      driver: "acpRegistry",
      instanceId: ProviderInstanceId.make("invincible-agent"),
      displayName: "Invincible-Agent",
    });
    expect(invAgent.supported).toBe(true);
    expect(invAgent.holdsCeiling).toBe(true);

    // Authoritative ceilingInstanceIds from bots.list overrides displayName/instanceId heuristics.
    const renamedInvAgent = {
      driver: "acpRegistry" as const,
      instanceId: ProviderInstanceId.make("work"),
      displayName: "Work",
    };
    const renamedSupport = botProviderSupport(renamedInvAgent, { ceilingInstanceIds: ["work"] });
    expect(renamedSupport.supported).toBe(true);
    expect(renamedSupport.holdsCeiling).toBe(true);
    const editedRenamed = botDraftToRecordInput(
      {
        ...emptyBotDraft({ instanceId: "work", model: "inv-1", holdsCeiling: true }),
        name: "docs",
        instructions: "Keep docs right.",
        taskUsdMode: "capped",
        taskUsd: "2.5",
      },
      "/repos/web",
      renamedInvAgent,
      { ceilingInstanceIds: ["work"] },
    );
    expect(editedRenamed.ok).toBe(true);
    if (editedRenamed.ok) {
      expect(editedRenamed.record.agent.ceiling).toBe(true);
      expect(editedRenamed.record.budget).toEqual({ taskUsd: 2.5, dayUsd: 5 });
    }

    // A capped bot whose agent a stale capability list no longer shows as holding a cap keeps its saved cap: saving
    // is refused with the reason, never silently turned into "none" (CodeRabbit r4866338879).
    const stale = botDraftToRecordInput(
      {
        ...emptyBotDraft({ instanceId: "work", model: "inv-1", holdsCeiling: true }),
        name: "docs",
        instructions: "Keep docs right.",
        taskUsdMode: "capped",
        taskUsd: "2.5",
      },
      "/repos/web",
      renamedInvAgent,
      { ceilingInstanceIds: [] },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("$2.50");

    // A base git wouldn't take as a branch name is refused before saving (CodeRabbit r4866666180).
    const badBase = botDraftToRecordInput(
      {
        ...emptyBotDraft({ instanceId: "work", model: "inv-1", holdsCeiling: true }),
        name: "docs",
        instructions: "Keep docs right.",
        base: "release.",
      },
      "/repos/web",
      renamedInvAgent,
      { ceilingInstanceIds: ["work"] },
    );
    expect(badBase).toEqual({ ok: false, error: "Invalid base branch: release." });
  });

  it("builds valid BotRecordInput payloads for Claude (ceiling: true) and Antigravity (taskUsd: none)", () => {
    const claudeBuilt = botDraftToRecordInput(
      {
        ...emptyBotDraft({
          instanceId: "claudeAgent",
          model: "claude-sonnet-4-5",
          holdsCeiling: true,
        }),
        name: "docs",
        instructions: "Keep docs right.",
      },
      "/repos/web",
      { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") },
    );
    expect(claudeBuilt.ok).toBe(true);
    if (claudeBuilt.ok) {
      expect(claudeBuilt.name).toBe("docs");
      expect(claudeBuilt.record.agent.ceiling).toBe(true);
      expect(claudeBuilt.record.budget).toEqual({ taskUsd: 1, dayUsd: 5 });
    }

    const agyBuilt = botDraftToRecordInput(
      {
        ...emptyBotDraft({
          instanceId: "antigravity",
          model: "gemini-3-pro",
          holdsCeiling: false,
        }),
        name: "triage",
        instructions: "Triage incoming issues.",
        taskUsdMode: "capped",
        taskUsd: "2",
      },
      "/repos/web",
      { driver: "antigravity", instanceId: ProviderInstanceId.make("antigravity") },
    );
    expect(agyBuilt.ok).toBe(true);
    if (agyBuilt.ok) {
      expect(agyBuilt.record.agent.ceiling).toBeUndefined();
      expect(agyBuilt.record.budget).toEqual({ taskUsd: "none", dayUsd: 5 });
    }

    const codexBuilt = botDraftToRecordInput(
      {
        ...emptyBotDraft({ instanceId: "codex", model: "gpt-5", holdsCeiling: false }),
        name: "docs",
        instructions: "Help.",
      },
      "/repos/web",
      { driver: "codex", instanceId: ProviderInstanceId.make("codex") },
    );
    expect(codexBuilt.ok).toBe(false);
    if (!codexBuilt.ok) expect(codexBuilt.error).toMatch(/Codex/i);
  });

  it("preserves saved agent.options on Edit when agent/model stay unchanged, and drops them when switched", () => {
    const saved = {
      name: "docs",
      project: "/repos/web",
      agent: {
        instanceId: "claudeAgent",
        model: "claude-sonnet-4-5",
        ceiling: true as const,
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      instructions: "Original instructions.",
      base: "main",
      deliver: "answer" as const,
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: true,
    };
    const draft = draftFromBotRecord(saved);
    const sameAgent = botDraftToRecordInput(
      { ...draft, dayUsd: "10", instructions: "Updated instructions." },
      "/repos/web",
      { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") },
    );
    expect(sameAgent.ok).toBe(true);
    if (sameAgent.ok) {
      expect(sameAgent.record.agent.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
    }

    const switchedModel = botDraftToRecordInput(
      { ...draft, model: "claude-opus-4-1" },
      "/repos/web",
      { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") },
    );
    expect(switchedModel.ok).toBe(true);
    if (switchedModel.ok) {
      expect(switchedModel.record.agent.options).toBeUndefined();
    }
  });

  it("keeps a bot's tools on Edit, an empty list as empty, and adds none to a bot without them", () => {
    const saved = {
      name: "docs",
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true as const },
      instructions: "Original instructions.",
      base: "main",
      deliver: "answer" as const,
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: true,
    };
    const claude = { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") };
    const edited = (
      record: typeof saved & { readonly tools?: { readonly mcp: ReadonlyArray<string> } },
    ) =>
      botDraftToRecordInput(
        { ...draftFromBotRecord(record), instructions: "Updated instructions." },
        "/repos/web",
        claude,
      );

    const none = edited({ ...saved, tools: { mcp: [] } });
    expect(none.ok && none.record.tools).toEqual({ mcp: [] });
    const some = edited({ ...saved, tools: { mcp: ["github"] } });
    expect(some.ok && some.record.tools).toEqual({ mcp: ["github"] });
    const absent = edited(saved);
    expect(absent.ok && "tools" in absent.record).toBe(false);
  });

  it("keeps a bot's machine pin, runsOn and pushFrom on Edit, and adds none to a bot without them", () => {
    const saved = {
      name: "ship",
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true as const },
      instructions: "Original instructions.",
      base: "main",
      deliver: "pr" as const,
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: true,
    };
    const claude = { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") };
    const edited = (
      record: typeof saved & {
        readonly machine?: string;
        readonly runsOn?: "macos" | "linux";
        readonly pushFrom?: string;
      },
    ) =>
      botDraftToRecordInput(
        { ...draftFromBotRecord(record), instructions: "Updated instructions." },
        "/repos/web",
        claude,
      );

    const pinned = edited({
      ...saved,
      machine: "environment-ultra",
      runsOn: "linux",
      pushFrom: "environment-ultra",
    });
    expect(pinned.ok && pinned.record).toMatchObject({
      instructions: "Updated instructions.",
      machine: "environment-ultra",
      runsOn: "linux",
      pushFrom: "environment-ultra",
    });
    const here = edited({ ...saved, machine: "here", runsOn: "macos" });
    expect(here.ok && [here.record.machine, here.record.runsOn]).toEqual(["here", "macos"]);
    const auto = edited(saved);
    expect(
      auto.ok && ["machine", "runsOn", "pushFrom"].filter((field) => field in auto.record),
    ).toEqual([]);
  });

  it("tells a save refused because the bot changed since it was opened from any other failure", () => {
    expect(
      isStaleBotSave({ _tag: "BotsRequestError", message: "@docs changed", stale: true }),
    ).toBe(true);
    expect(
      isStaleBotSave({ _tag: "BotsRequestError", message: "belongs to another project" }),
    ).toBe(false);
    expect(isStaleBotSave(new Error("network"))).toBe(false);
    expect(isStaleBotSave(null)).toBe(false);
  });

  it("changes botsListRefreshSignature when a cancelled bot run updates updatedAt after onEnd accounting", () => {
    const before = botsListRefreshSignature({
      definition: { revision: 3 },
      runs: [
        {
          runId: "bot-1",
          workflow: "bot",
          status: "cancelled",
          endedAt: "2026-12-10T00:10:00.000Z",
          updatedAt: "2026-12-10T00:10:00.000Z",
        },
      ],
    });
    const afterAccounting = botsListRefreshSignature({
      definition: { revision: 3 },
      runs: [
        {
          runId: "bot-1",
          workflow: "bot",
          status: "cancelled",
          endedAt: "2026-12-10T00:10:00.000Z",
          updatedAt: "2026-12-10T00:10:05.000Z",
        },
      ],
    });
    expect(afterAccounting).not.toBe(before);
  });
});

describe("botsUnsupportedByServer", () => {
  it("reads both ways a server without bots.list refuses it as unsupported, and nothing else", () => {
    // A server from before the Bots RPC: its auth layer has no scope for the method and refuses first.
    expect(
      botsUnsupportedByServer("RPC method bots.list has no declared authorization scope."),
    ).toBe(true);
    expect(botsUnsupportedByServer("Unknown request tag: bots.list")).toBe(true);
    expect(
      botsUnsupportedByServer("RPC method threads.list has no declared authorization scope."),
    ).toBe(false);
    expect(botsUnsupportedByServer("Server unreachable")).toBe(false);
  });
});

describe("botsCeilingSignature", () => {
  const config = (agentId: string, extra: Record<string, unknown> = {}) => ({
    providers: [
      { instanceId: "claude", driver: "claudeAgent", version: "1.0.0", ...extra },
      { instanceId: "acp", driver: "acpRegistry", version: "1.0.0", ...extra },
    ],
    settings: {
      providerInstances: {
        acp: { driver: "acpRegistry", config: { source: "registry", agentId } },
      },
    },
  });

  it("changes when what bots.list derives ceilingInstanceIds from changes, and only then", () => {
    const base = botsCeilingSignature(config("invincible-agent"));
    // An ACP instance switching agents changes whether it holds the per-task ceiling.
    expect(botsCeilingSignature(config("other-agent"))).not.toBe(base);
    // Provider version and status churn don't.
    expect(botsCeilingSignature(config("invincible-agent", { version: "2.0.0" }))).toBe(base);
    // Order doesn't matter.
    const reversed = config("invincible-agent");
    expect(
      botsCeilingSignature({ ...reversed, providers: [...reversed.providers].reverse() }),
    ).toBe(base);
    // A new provider does.
    const added = config("invincible-agent");
    expect(
      botsCeilingSignature({
        ...added,
        providers: [...added.providers, { instanceId: "pi", driver: "pi", version: "1" }],
      }),
    ).not.toBe(base);
    expect(botsCeilingSignature(null)).toBe("");
  });
});

describe("where a bot's runs go, in the form", () => {
  const machines = [
    { environmentId: "env-ultra", label: "Ultra" },
    { environmentId: "env-mini", label: "mini" },
  ];

  it("offers the best machine, this server, each linked machine, and a pin no longer linked", () => {
    expect(botMachineChoices(machines, undefined).map((choice) => choice.value)).toEqual([
      "auto",
      "here",
      "env-ultra",
      "env-mini",
    ]);
    expect(botMachineChoices(machines, "env-gone").at(-1)).toEqual({
      value: "env-gone",
      label: "env-gone (not linked now)",
      linked: true,
    });
    expect(botMachineChoices(machines, "here")).toHaveLength(4);
  });

  it("reads a record's placement into the form and writes the form back, pushFrom naming only a linked pin", () => {
    expect(botPlacementForm(undefined)).toEqual({
      machine: "auto",
      runsOn: "any",
      pushFromPin: false,
    });
    const pinned = { machine: "env-ultra", runsOn: "linux" as const, pushFrom: "env-ultra" };
    expect(botPlacementForm(pinned)).toEqual({
      machine: "env-ultra",
      runsOn: "linux",
      pushFromPin: true,
    });
    expect(botPlacementFromForm(botPlacementForm(pinned))).toEqual(pinned);
    expect(botPlacementFromForm({ machine: "auto", runsOn: "any", pushFromPin: true })).toEqual({});
    expect(botPlacementFromForm({ machine: "here", runsOn: "macos", pushFromPin: true })).toEqual({
      machine: "here",
      runsOn: "macos",
    });
  });

  it("says when the placement can't deliver what the bot is set to", () => {
    const linked = { machine: "env-ultra", runsOn: "any" as const, pushFromPin: false };
    expect(botPlacementNote(linked, "answer", false)).toBeNull();
    expect(botPlacementNote({ ...linked, machine: "auto" }, "pr", false)).toBeNull();
    expect(botPlacementNote(linked, "branch", false)).toMatch(/branch only from this server/);
    expect(botPlacementNote(linked, "pr", true)).toMatch(/limited to some MCP servers/);
    expect(botPlacementNote(linked, "pr", false)).toBeNull();
  });

  it("refuses to save a pull-request bot pinned to a linked machine until it says the push is that machine's", () => {
    const saved = {
      name: "ship",
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true as const },
      instructions: "Open pull requests.",
      base: "main",
      deliver: "pr" as const,
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: true,
    };
    const claude = { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") };
    const draft = draftFromBotRecord(saved);
    const unconfirmed = botDraftToRecordInput(
      {
        ...draft,
        placement: botPlacementFromForm({
          machine: "env-ultra",
          runsOn: "any",
          pushFromPin: false,
        }),
      },
      "/repos/web",
      claude,
    );
    expect(unconfirmed).toEqual({
      ok: false,
      error:
        "This bot opens pull requests on the machine it's pinned to, with that machine's accounts: turn on “Open pull requests from” that machine to say so, or pin it here.",
    });
    const confirmed = botDraftToRecordInput(
      {
        ...draft,
        placement: botPlacementFromForm({ machine: "env-ultra", runsOn: "any", pushFromPin: true }),
      },
      "/repos/web",
      claude,
    );
    expect(confirmed.ok && [confirmed.record.machine, confirmed.record.pushFrom]).toEqual([
      "env-ultra",
      "env-ultra",
    ]);
  });
});

describe("a scheduled message to a room", () => {
  it("starts from the only listening bot's mention, or every listening bot's", () => {
    expect(defaultRoomPrompt(["docs"])).toBe("@docs ");
    expect(defaultRoomPrompt(["docs", "ship"])).toBe("@all ");
    expect(defaultRoomPrompt([])).toBe("");
  });

  it("is named Room: and its message's first line, cut to 60 characters", () => {
    expect(roomScheduleTitle("@docs check the README")).toBe("Room: @docs check the README");
    expect(roomScheduleTitle("  @all \n second line")).toBe("Room: @all");
    expect(roomScheduleTitle("")).toBe("Room:");
    const long = roomScheduleTitle(`@docs ${"a".repeat(80)}`);
    expect(long).toBe(`Room: @docs ${"a".repeat(47)}…`);
    expect(long).toHaveLength(60);
  });
});

describe("the morning brief's template", () => {
  const claude = { instanceId: "claudeAgent", model: "claude-sonnet-4-5", holdsCeiling: true };

  it("walls the brief to the project's GitHub and mail servers that are on, and only those", () => {
    expect(
      briefServers({
        github: { enabled: true },
        gmail: { enabled: true },
        "work-mail": { enabled: true },
        linear: { enabled: true },
        "github-old": { enabled: false },
      }),
    ).toEqual(["github", "gmail", "work-mail"]);
    expect(briefServers({})).toEqual([]);
  });

  it("fills the form for @brief: its instructions, an answer, the default caps, and that wall", () => {
    const { draft, wallNote } = morningBriefDraft({
      ...claude,
      servers: { github: { enabled: true }, gmail: { enabled: true } },
    });
    expect(draft).toMatchObject({
      name: "brief",
      instanceId: "claudeAgent",
      model: "claude-sonnet-4-5",
      deliver: "answer",
      taskUsdMode: "capped",
      taskUsd: "1",
      dayUsd: "5",
      listen: false,
      notify: true,
      tools: { mcp: ["github", "gmail"] },
    });
    expect(draft.instructions).toMatch(/starred or marked important/);
    expect(draft.instructions).toMatch(/pull requests/);
    expect(wallNote).toBeNull();
  });

  it("with no GitHub or mail server, walls it to none and says so, never leaving the wall open", () => {
    const { draft, wallNote } = morningBriefDraft({
      ...claude,
      servers: { linear: { enabled: true } },
    });
    expect(draft.tools).toEqual({ mcp: [] });
    expect(wallNote).toMatch(/no GitHub or mail server/);
  });

  it("round-trips notify through draftFromBotRecord and botDraftToRecordInput, omitting it when off", () => {
    const provider = { driver: "claudeAgent", instanceId: ProviderInstanceId.make("claudeAgent") };
    const saved = {
      name: "brief",
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true as const },
      instructions: "Write the brief.",
      base: "main",
      deliver: "answer" as const,
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: false,
      notify: true,
    };
    const on = botDraftToRecordInput(draftFromBotRecord(saved), "/repos/web", provider);
    expect(on.ok && on.record.notify).toBe(true);
    const off = botDraftToRecordInput(
      { ...draftFromBotRecord(saved), notify: false },
      "/repos/web",
      provider,
    );
    expect(off.ok && "notify" in off.record).toBe(false);
  });
});
