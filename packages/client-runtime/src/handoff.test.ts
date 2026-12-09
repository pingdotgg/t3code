import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveSwitchNote,
  type HandoffSwitchItem,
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
  status: "completed",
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

describe("switch notes", () => {
  const pi = ProviderInstanceId.make("pi");
  const work = ProviderInstanceId.make("codex_work");
  const gpt = "gpt-6.1-sol";
  const piGpt = "cliproxyapi/gpt-6.1-sol";
  const selection = (model: string, instanceId = from, id = "effort", value?: string) => ({
    instanceId,
    model,
    ...(value === undefined ? {} : { options: [{ id, value }] }),
  });
  const model = (slug: string, name: string, id: string, high = "high") => ({
    slug,
    name,
    capabilities: {
      optionDescriptors: [
        {
          id,
          type: "select",
          options: [
            { id: high, label: high === "HIGH" ? " high " : "High", isDefault: true },
            { id: "medium", label: "Medium" },
            { id: "xhigh", label: "XHigh" },
          ],
        },
      ],
    },
  });
  const codexModels = [
    model(gpt, "GPT-6.1-Sol", "effort"),
    model("opus", "Opus 5.5", "effort"),
    { slug: "no-reasoning", name: "No reasoning" },
  ];
  const providers = [
    {
      instanceId: from,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Personal",
      models: codexModels,
    },
    {
      instanceId: work,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      models: codexModels,
    },
    {
      instanceId: pi,
      driver: ProviderDriverKind.make("pi"),
      models: [
        { ...model(piGpt, "  6.1 Sol  ", "thinking", "HIGH"), subProvider: "cliproxyapi" },
        model("pi/opus", "Opus 5.5", "thinking"),
      ],
    },
  ] as unknown as ServerProvider[];

  it.each([
    { providerChanged: false, modelChanged: false, effortChanged: false, labels: null },
    { providerChanged: false, modelChanged: false, effortChanged: true, labels: ["High", "XHigh"] },
    {
      providerChanged: false,
      modelChanged: true,
      effortChanged: false,
      labels: ["6.1 Sol", "Opus 5.5"],
    },
    {
      providerChanged: false,
      modelChanged: true,
      effortChanged: true,
      labels: ["6.1 Sol High", "Opus 5.5 XHigh"],
    },
    { providerChanged: true, modelChanged: false, effortChanged: false, labels: ["", ""] },
    { providerChanged: true, modelChanged: false, effortChanged: true, labels: ["High", "XHigh"] },
    {
      providerChanged: true,
      modelChanged: true,
      effortChanged: false,
      labels: ["6.1 Sol", "Opus 5.5"],
    },
    {
      providerChanged: true,
      modelChanged: true,
      effortChanged: true,
      labels: ["6.1 Sol High", "Opus 5.5 XHigh"],
    },
  ])(
    "shows only changed axes ($providerChanged, $modelChanged, $effortChanged)",
    ({ providerChanged, modelChanged, effortChanged, labels }) => {
      const note = resolveSwitchNote(
        {
          from: selection(gpt),
          to: selection(
            providerChanged ? (modelChanged ? "pi/opus" : piGpt) : modelChanged ? "opus" : gpt,
            providerChanged ? pi : from,
            providerChanged ? "thinking" : "effort",
            effortChanged ? "xhigh" : undefined,
          ),
        },
        providers,
      );
      if (labels === null) {
        expect(note).toBeNull();
      } else {
        expect(note).toMatchObject({
          providerChanged,
          modelChanged,
          effortChanged,
          from: { label: labels[0] },
          to: { label: labels[1] },
        });
      }
    },
  );

  it("includes both account names for a same-driver switch", () => {
    expect(
      resolveSwitchNote({ from: selection(gpt), to: selection(gpt, work) }, providers),
    ).toMatchObject({ showAccountNames: true, from: { label: "Personal" }, to: { label: "Work" } });
  });

  it("keeps effort in the details when the other model has no control", () => {
    expect(
      resolveSwitchNote({ from: selection(gpt), to: selection("no-reasoning") }, providers),
    ).toMatchObject({
      effortChanged: false,
      from: { label: "6.1 Sol", effort: "High" },
      to: { label: "No reasoning", effort: null },
    });
  });

  it("reads recorded effort when the model catalog is missing", () => {
    expect(
      resolveSwitchNote(
        {
          from: selection("unlisted", from, "reasoning_effort", "High"),
          to: selection("unlisted", pi, "thinking_level", "Medium"),
        },
        providers,
      ),
    ).toMatchObject({
      providerChanged: true,
      modelChanged: false,
      effortChanged: true,
      from: { label: "High" },
      to: { label: "Medium" },
    });
  });

  const handoff: HandoffSwitchItem = {
    type: "handoff",
    runId: RunId.make("target"),
    status: "completed",
    fromModelSelections: [selection(gpt), selection("opus")],
    fromProviderInstanceIds: [from],
    toProviderInstanceId: pi,
    toModel: "stale-model",
  };
  const target = {
    ...run("target", 6, pi, piGpt),
    modelSelection: selection(piGpt, pi, "thinking", "medium"),
  };

  it("uses the last visible active run and the destination run's full selection", () => {
    const previous = run("previous", 2, from, gpt);
    const older = run("older", 1, from, "opus");
    const rolledBack = { ...run("undone", 3, from, "opus"), status: "rolled_back" as const };
    const queued = { ...run("queued", 4, from, "opus"), status: "queued" as const };
    const unshown = run("hidden", 5, from, "opus");
    const runs = [target, rolledBack, previous, unshown, queued, older];
    const shownRunIds = new Set([older.id, previous.id, rolledBack.id, queued.id, target.id]);
    expect(resolveSwitchNote({ handoff, runs, shownRunIds }, providers)).toMatchObject({
      providerChanged: true,
      modelChanged: false,
      effortChanged: true,
      from: { label: "High", modelName: "6.1 Sol" },
      to: { label: "Medium", modelName: "6.1 Sol" },
    });
  });

  it("falls back to the last recorded source on paged history", () => {
    expect(
      resolveSwitchNote({ handoff, runs: [target], shownRunIds: new Set() }, providers),
    ).toMatchObject({ from: { modelName: "Opus 5.5" }, to: { modelName: "6.1 Sol" } });
    expect(
      resolveSwitchNote(
        {
          handoff: { ...handoff, fromModelSelections: [] },
          runs: [],
          shownRunIds: new Set(),
        },
        providers,
      ),
    ).toMatchObject({
      from: { instanceId: from },
      to: { modelName: "stale-model" },
    });
  });

  it("hides a same-model recovery and keeps a failed recovery visible", () => {
    const recovery = {
      ...handoff,
      toProviderInstanceId: from,
      toModel: gpt,
      fromModelSelections: [selection(gpt)],
    };
    const source = { handoff: recovery, runs: [], shownRunIds: new Set<RunId>() };
    expect(resolveSwitchNote(source, providers)).toBeNull();
    expect(
      resolveSwitchNote({ ...source, handoff: { ...recovery, status: "failed" } }, providers),
    ).toMatchObject({
      handoffStatus: "failed",
      providerChanged: false,
      modelChanged: false,
      effortChanged: false,
    });
  });

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveSwitchNote(
        {
          from: selection("retired", from, "variant", "t3:default"),
          to: selection("retired", from, "variant", "high"),
        },
        providers,
      ),
    ).toMatchObject({
      providerChanged: false,
      modelChanged: false,
      effortChanged: true,
      from: { label: "Default" },
      to: { label: "high" },
    });
  });
});
