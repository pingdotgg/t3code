import {
  ContextHandoffId,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";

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

  it("compares with the latest started run when an older run's update arrives last", () => {
    // A windowed snapshot can omit an older run; a later update for it (a delegated task
    // finishing) is appended after the run that already took the handoff.
    const handedOff = {
      ...projection,
      runs: [
        {
          ...projection.runs[0]!,
          ...run("target", 2, to, "destination"),
          status: "running" as const,
          contextHandoffId: ContextHandoffId.make("handoff"),
        },
        projection.runs[0]!,
      ],
    };

    expect(
      resolvePendingHandoff(handedOff, { instanceId: to, model: "destination" }, []),
    ).toBeNull();
  });

  it("handles queued scheduled fresh runs, queued follow-ups after /clear, and pre-start interrupts", () => {
    const selection = { instanceId: to, model: "first" };
    // A queued scheduled fresh run has no visible turn item yet; its scheduledTaskId lives on messages.
    const queuedScheduled = {
      ...projection,
      runs: [
        ...projection.runs,
        {
          ...run("sched-fresh", 2, to, "first"),
          userMessageId: "msg-sched",
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
      ],
      messages: [{ id: "msg-sched", runId: RunId.make("sched-fresh"), scheduledTaskId: "task" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(queuedScheduled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);

    // A non-fresh run queued behind an unstarted /clear run does not re-enable handoff from before /clear.
    const clearThenQueued = {
      ...projection,
      runs: [
        ...projection.runs,
        {
          ...run("fresh", 2, to, "first"),
          status: "starting",
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
        {
          ...run("follow-up", 3, to, "first"),
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
        },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(clearThenQueued, selection, [])).toBeNull();

    // A non-fresh run queued behind an active run and a queued /clear still suppresses handoff.
    const activeQueuedClear = {
      ...projection,
      runs: [
        { ...projection.runs[0]!, status: "running" as const },
        {
          ...run("fresh", 2, to, "first"),
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
        {
          ...run("follow-up", 3, to, "first"),
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
        },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(activeQueuedClear, selection, [])).toBeNull();

    // On an idle thread a manual send runs ahead of held or usage-limited queued /clear runs
    // and hands off from the latest provider, even when an older queued /clear remains behind.
    const idleHeldClear = {
      ...projection,
      runs: [
        { ...projection.runs[0]!, status: "interrupted" as const },
        {
          ...run("fresh-held", 2, from, "source"),
          status: "queued",
          queueHeld: true,
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(idleHeldClear, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);

    const idleUsageLimitedClear = {
      ...projection,
      runs: [
        { ...projection.runs[0]!, status: "failed" as const },
        {
          ...run("fresh-limited", 2, from, "source"),
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(idleUsageLimitedClear, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);

    const olderQueuedClearAfterManualAhead = {
      ...projection,
      runs: [
        {
          ...run("ahead", 3, to, "first"),
          status: "completed" as const,
          contextHandoffId: ContextHandoffId.make("handoff"),
          startedAt: "2026-10-11T00:02:00Z",
        },
        { ...projection.runs[0]!, status: "failed" as const },
        {
          ...run("fresh-limited", 2, from, "source"),
          status: "queued",
          contextHandoffId: null,
          startedAt: null,
          freshContext: true,
        },
      ],
    } as unknown as typeof projection;
    expect(
      resolvePendingHandoff(
        olderQueuedClearAfterManualAhead,
        { instanceId: from, model: "source" },
        [],
      )?.from,
    ).toEqual([{ instanceId: to, model: "first" }]);

    // Stopping a /clear or handed-off run before provider start commits its provider as the latest owner.
    for (const interruptedRun of [
      {
        ...run("interrupted-fresh", 2, to, "first"),
        status: "interrupted",
        contextHandoffId: null,
        startedAt: null,
        freshContext: true,
      },
      {
        ...run("interrupted-handoff", 2, to, "first"),
        status: "interrupted",
        contextHandoffId: ContextHandoffId.make("handoff"),
        startedAt: null,
      },
    ]) {
      const interrupted = {
        ...projection,
        runs: [interruptedRun, projection.runs[0]!],
      } as unknown as typeof projection;
      expect(resolvePendingHandoff(interrupted, selection, [])).toBeNull();
      expect(
        resolvePendingHandoff(interrupted, { instanceId: from, model: "source" }, [])?.from,
      ).toEqual([{ instanceId: to, model: "first" }]);
    }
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
