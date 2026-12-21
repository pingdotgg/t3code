import {
  ContextHandoffId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveContextHandoffPresentation,
  makeContextHandoffRowAtom,
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";
import { v2MessageRow, v2Now, v2ThreadId } from "./state/orchestrationV2TestFixtures.ts";

const from = ProviderInstanceId.make("codex_personal");
const to = ProviderInstanceId.make("claudeAgent");
const run = (
  id: string,
  ordinal: number,
  instanceId: ProviderInstanceId,
  model: string,
): HandoffTimelineRun => ({
  id: RunId.make(id),
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model },
});

const projection = {
  runs: [
    {
      ...run("source", 1, from, "source"),
      status: "completed",
      contextHandoffId: null,
      startedAt: "2026-10-11T00:00:00Z",
    },
  ],
  visibleTurnItems: [{ item: { type: "user_message" } }],
} as unknown as OrchestrationV2ThreadProjection;

describe("pending context handoff", () => {
  it("appears on selection, updates the destination, and disappears on returning", () => {
    expect(resolvePendingHandoff(projection, { instanceId: to, model: "first" }, [])).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "first" },
    });
    expect(
      resolvePendingHandoff(projection, { instanceId: to, model: "second" }, [])?.to.model,
    ).toBe("second");
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "source" }, [])).toBeNull();
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "other" }, [])).toBeNull();
  });

  it("is none for a fresh session until its run starts", () => {
    const selection = { instanceId: to, model: "first" };
    // Armed by /clear, before the send.
    expect(resolvePendingHandoff(projection, selection, [], true)).toBeNull();
    const fresh = {
      ...run("fresh", 2, to, "first"),
      status: "starting",
      contextHandoffId: null,
      startedAt: null,
      freshContext: true,
    };
    const sent = {
      ...projection,
      runs: [...projection.runs, fresh],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(sent, selection, [])).toBeNull();
    // Cancelled before it started, it sent nothing, so the old conversation is still handed off.
    const cancelled = {
      ...projection,
      runs: [...projection.runs, { ...fresh, status: "cancelled" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(cancelled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // A scheduled task's fresh run leaves the thread's conversation to hand off.
    const scheduled = {
      runs: sent.runs,
      visibleTurnItems: [
        ...projection.visibleTurnItems,
        { item: { type: "user_message", runId: fresh.id, scheduledTaskId: "task" } },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(scheduled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // Once it starts, a switch away from it hands its conversation off as usual.
    const started = {
      ...projection,
      runs: [...projection.runs, { ...fresh, startedAt: "2026-10-11T00:01:00Z" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(started, { instanceId: from, model: "source" }, [])?.from).toEqual(
      [{ instanceId: to, model: "first" }],
    );
  });
});

describe("context handoff presentation", () => {
  const runId = RunId.make("target");
  const present = (overrides: Partial<Parameters<typeof deriveContextHandoffPresentation>[0]>) =>
    deriveContextHandoffPresentation({
      itemStatus: "completed",
      itemRunId: runId,
      delivery: undefined,
      targetRun: undefined,
      targetName: "Claude",
      ...overrides,
    });

  it("reports where the handoff went", () => {
    expect(
      present({
        delivery: { status: "injected", runId },
        targetRun: { status: "running" },
      }),
    ).toMatchObject({ state: "delivered", tone: "neutral" });
    expect(
      present({
        delivery: { status: "inline", runId: RunId.make("later") },
        targetRun: { status: "failed" },
      }),
    ).toMatchObject({ state: "delivered_later", tone: "neutral" });
    expect(
      present({
        delivery: { status: "pending" },
        targetRun: { status: "starting" },
      }),
    ).toMatchObject({ state: "handing_off", tone: "neutral" });
    expect(
      present({
        delivery: { status: "pending" },
        targetRun: { status: "running" },
      }),
    ).toMatchObject({ state: "handing_off", tone: "neutral" });
    // Delivery is persisted after the run starts; until then a running carrier is still handing off.
    expect(present({ targetRun: { status: "running" } })).toMatchObject({
      state: "handing_off",
      tone: "neutral",
    });
    expect(present({ targetRun: { status: "completed" } })).toMatchObject({
      state: "waiting",
      tone: "neutral",
    });
  });

  it("follows a refused handoff through a retry without a second handoff item", () => {
    const providerThreadId = ProviderThreadId.make("destination");
    const id = ContextHandoffId.make("handoff");
    const failed: OrchestrationV2Run = {
      ...projection.runs[0]!,
      ...run("target", 2, to, "Claude"),
      providerThreadId,
      contextHandoffId: id,
      startedAt: null,
      status: "failed",
    };
    const handoff: OrchestrationV2ContextHandoff = {
      id,
      threadId: v2ThreadId,
      targetRunId: failed.id,
      toProviderThreadId: providerThreadId,
      fromProviderThreadIds: [],
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "full_thread_summary",
      status: "ready",
      summaryMessageId: null,
      summaryText: "",
      createdByProviderInstanceId: null,
      createdAt: v2Now,
      updatedAt: v2Now,
    };
    const retry = { ...failed, ...run("retry", 3, to, "Claude"), contextHandoffId: null };
    const environmentId = EnvironmentId.make("env");
    const thread = Atom.make({ environmentId, projection });
    const row = makeContextHandoffRowAtom({
      thread,
      providers: Atom.make([]),
      item: {
        ...v2MessageRow("handoff", 2).item,
        providerThreadId,
        type: "handoff",
        runId: failed.id,
        contextHandoffId: id,
        fromProviderThreadIds: [],
        fromProviderInstanceIds: [from],
        toProviderThreadId: providerThreadId,
        toProviderInstanceId: to,
        strategy: handoff.strategy,
      },
    });
    const registry = AtomRegistry.make();
    const update = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      delivery?: OrchestrationV2ContextHandoff["delivery"],
      messages: OrchestrationV2ThreadProjection["messages"] = [],
    ) => {
      const next = {
        ...projection,
        messages,
        runs: [...projection.runs, failed, ...runs],
        contextHandoffs: [delivery ? { ...handoff, delivery } : handoff],
      };
      registry.set(thread, { environmentId, projection: next });
      return {
        ...registry.get(row),
        footer: resolvePendingHandoff(next, retry.modelSelection, []),
      };
    };
    expect(update([])).toMatchObject({ state: "not_delivered", tone: "warning" });
    expect(
      update([{ ...retry, status: "starting", providerThreadId: ProviderThreadId.make("other") }])
        .state,
    ).toBe("not_delivered");
    expect(update([{ ...retry, status: "queued" }]).state).toBe("not_delivered");
    for (const status of ["preparing", "starting", "running"] as const) {
      const current = update([
        { ...retry, status, startedAt: status === "running" ? v2Now : null },
      ]);
      expect(current).toMatchObject({ state: "handing_off", tone: "neutral", footer: null });
      expect(mSource(current.label!)).toBe("Handing off context…");
    }
    expect(update([retry])).toMatchObject({ state: "not_delivered", tone: "warning" });
    // A slash command turn defers the handoff instead of carrying it.
    const command = {
      ...retry,
      status: "running",
      startedAt: v2Now,
      userMessageId: MessageId.make("command"),
    } as const;
    expect(
      update([command], undefined, [
        { id: command.userMessageId, text: "/compact", attachments: [] },
      ] as unknown as OrchestrationV2ThreadProjection["messages"]).state,
    ).toBe("not_delivered");
    const later = {
      ...retry,
      ...run("later", 4, to, "Claude"),
      status: "running",
      startedAt: v2Now,
    } as const;
    const delivery = { nativeThreadId: "native", runId: later.id, itemIds: [] };
    // Dispatch can change a queued run's ordinal without moving it in the live projection.
    expect(update([later, retry]).state).toBe("handing_off");
    expect(update([retry, later], { ...delivery, status: "pending" }).state).toBe("handing_off");
    expect(update([retry, later], { ...delivery, status: "inline" })).toMatchObject({
      state: "delivered_later",
      tone: "neutral",
      footer: null,
    });
    registry.dispose();
  });

  it("says when the run ended before carrying it, and keeps the failed row", () => {
    expect(
      present({
        delivery: { status: "pending" },
        targetRun: { status: "cancelled" },
      }),
    ).toMatchObject({ state: "not_delivered", tone: "warning" });
    expect(
      present({
        delivery: { status: "pending" },
        targetRun: { status: "failed" },
      }),
    ).toMatchObject({ state: "not_delivered", tone: "warning" });
    expect(present({ itemStatus: "failed" })).toMatchObject({
      state: "failed",
      tone: "danger",
    });
    // A refusal at turn start restores the handoff after the run started; the server still carries it.
    expect(present({ targetRun: { status: "failed" } })).toMatchObject({
      state: "not_delivered",
      tone: "warning",
    });
  });
});

describe("model switch change", () => {
  const selection = (model: string, options?: Record<string, string>) => ({
    instanceId: from,
    model,
    ...(options === undefined
      ? {}
      : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
  });
  const providers = [
    {
      instanceId: from,
      models: ["gpt", "mini"].map((slug) => ({
        slug,
        capabilities: {
          optionDescriptors: [
            { id: "serviceTier", type: "select", options: [{ id: "fast", label: "Fast" }] },
            {
              id: "thought_level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ServerProvider[];

  it("shows only what changed, reading an unset effort as the default", () => {
    expect(
      resolveModelSwitchChange(
        { from: selection("gpt"), to: selection("gpt", { thought_level: "high" }) },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Medium", to: "High" } });
    expect(
      resolveModelSwitchChange({ from: selection("gpt"), to: selection("mini") }, providers),
    ).toEqual({ modelChanged: true, effort: null });
  });

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveModelSwitchChange(
        {
          from: selection("retired", { variant: "t3:default" }),
          to: selection("retired", { variant: "high" }),
        },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Default", to: "high" } });
  });
});
