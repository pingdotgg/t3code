import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  deriveWorkflowGroups,
  isWorkflowScriptMessage,
  projectedSubagentsToRuntime,
  promptTitle,
  resolveWorkflowOpening,
  workflowMemberModelSelection,
} from "./subagentRuntime.ts";
import {
  resolveSubagentMetadata,
  subagentRowModelLabel,
  withoutExecutedModelNote,
} from "./subagentDisplay.ts";
import { formatSubagentEffort } from "./threadExecution.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

type ProjectedSubagent = Parameters<typeof projectedSubagentsToRuntime>[0][number];

function subagent(overrides: Partial<ProjectedSubagent> = {}): ProjectedSubagent {
  return {
    id: "coordinator",
    title: "probe",
    prompt: "export const meta = …",
    model: "claude-opus-5[1m]",
    status: "running" satisfies OrchestrationV2Subagent["status"],
    result: null,
    startedAt: at("2026-08-01T10:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-08-01T10:00:05.000Z"),
    ...overrides,
  };
}

const member = (
  overrides: Partial<OrchestrationV2SubagentWorkflow["agents"][number]> = {},
): OrchestrationV2SubagentWorkflow["agents"][number] => ({
  index: 1,
  label: "alpha:one",
  state: "running",
  phaseIndex: 1,
  phaseTitle: "Alpha",
  ...overrides,
});

const groupsOf = (subagents: ReadonlyArray<ProjectedSubagent>) =>
  deriveWorkflowGroups(projectedSubagentsToRuntime(subagents));

describe("projectedSubagentsToRuntime workflow expansion", () => {
  it("uses a settled member's wall-clock completion separately from its execution duration", () => {
    const [, settled, stopped, failed, reused] = projectedSubagentsToRuntime([
      subagent({
        status: "completed",
        completedAt: at("2026-08-01T10:00:09.000Z"),
        workflow: {
          phases: [],
          agents: [
            member({
              state: "completed",
              model: "claude-opus-5[1m]",
              effort: "xhigh",
              speed: "standard",
              startedAt: Date.UTC(2026, 7, 1, 10, 0, 0),
              durationMs: 1500,
              completedAt: Date.UTC(2026, 7, 1, 10, 0, 4, 432),
              totalTokens: 71_141,
              toolCalls: 3,
              prompt: "Reply with exactly: A1",
              result: "A1",
            }),
            member({ index: 2, state: "failed", stopped: true, result: "Stopped" }),
            member({ index: 3, state: "failed", result: "Boom" }),
            member({ index: 4, state: "completed", cached: true }),
          ],
        },
      }),
    ]);
    expect([stopped?.status, stopped?.error]).toEqual(["cancelled", null]);
    expect([failed?.status, failed?.error]).toEqual(["failed", "Boom"]);
    expect([reused?.cached, failed?.cached, reused?.usage]).toEqual([true, undefined, null]);
    expect(settled?.status).toBe("completed");
    expect(settled?.completedAt).toBe("2026-08-01T10:00:04.432Z");
    expect(settled?.result).toBe("A1");
    expect(settled?.model).toBe("claude-opus-5[1m]");
    expect(settled?.effort).toBe("xhigh");
    expect(settled?.speed).toBe("standard");
    expect(settled?.progress).toBe("Reply with exactly: A1");
    expect(settled?.usage).toEqual({ totalTokens: 71_141, toolUses: 3, durationMs: 1500 });
    const instanceId = ProviderInstanceId.make("claudeAgent");
    expect(workflowMemberModelSelection(settled!, instanceId)).toEqual({
      instanceId,
      model: "claude-opus-5[1m]",
      options: [
        { id: "effort", value: "xhigh" },
        { id: "fastMode", value: false },
      ],
    });
    expect(workflowMemberModelSelection({ model: null, effort: "xhigh" }, instanceId)).toBe(
      undefined,
    );
    const provider = {
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [
        { slug: "claude-opus-5", name: "Claude Opus 5", isCustom: false, capabilities: null },
      ],
    };
    const modelSelection = workflowMemberModelSelection(settled!, instanceId);
    const { modelSlug } = resolveSubagentMetadata({
      model: settled!.model,
      modelSelection,
      provider,
    });
    expect(formatSubagentEffort({ modelSlug, modelSelection, provider })).toBe("xhigh");
  });

  it("labels a reported ID outside the catalog by its catalog selection", () => {
    const provider = {
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select" as const,
                role: "reasoning" as const,
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ],
    };
    const modelSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    };
    const { modelLabel, modelSlug } = resolveSubagentMetadata({
      model: "gemini-4-neon-high",
      modelSelection,
      provider,
    });
    expect([modelLabel, modelSlug]).toEqual(["Neon", "gemini-4-neon"]);
    expect(formatSubagentEffort({ modelSlug, modelSelection, provider })).toBe("High");
    expect(resolveSubagentMetadata({ model: "gemini-4-neon-high", provider }).modelSlug).toBe(
      "gemini-4-neon-high",
    );
  });

  it("shows a routed delegate's reported model even if only Auto is in the catalog", () => {
    const provider = {
      driver: ProviderDriverKind.make("pi"),
      models: [{ slug: "router/auto", name: "Auto", isCustom: false, capabilities: null }],
    };
    const selected = { model: "router/auto" };
    const input = { ...selected, modelSelection: selected, provider };
    const model = "claude-code/claude-sonnet-5-5";
    expect(resolveSubagentMetadata({ ...input, executedModel: model })).toMatchObject({
      modelSlug: model,
      modelLabel: "claude-code/Claude Sonnet 5.5",
    });
    // A blank report, or the requested model with its thinking level, is the requested model.
    expect(resolveSubagentMetadata({ ...input, executedModel: "  " }).modelLabel).toBe("Auto");
    expect(
      resolveSubagentMetadata({ ...input, executedModel: "router/auto-high" }).modelLabel,
    ).toBe("Auto");
  });

  it("labels a row with the short model name and strips only the note for that model", () => {
    const model = "claude-code/claude-sonnet-5-5";
    expect(subagentRowModelLabel(model)).toBe("Claude Sonnet 5.5");
    const note = `Requested model router/auto; the provider reported running ${model}.`;
    expect(withoutExecutedModelNote(`${note}\n\nDone.`, model)).toBe("Done.");
    // A reply that quotes such a sentence about another model is the delegate's own text.
    const quoted = `Requested model router/auto; the provider reported running gpt-5.4.\n\nDone.`;
    expect(withoutExecutedModelNote(quoted, model)).toBe(quoted);
  });

  it.each(["completed"] as const)(
    "settles unfinished members when the coordinator is %s",
    (status) => {
      const groups = groupsOf([
        subagent({
          status,
          completedAt: at("2026-08-01T10:00:09.000Z"),
          workflow: {
            phases: [],
            agents: [
              member(),
              member({ index: 2, state: "queued" }),
              member({
                index: 3,
                state: "completed",
                startedAt: Date.UTC(2026, 7, 1, 10, 0, 0),
                durationMs: 1500,
              }),
            ],
          },
        }),
      ]);
      expect(groups[0]?.workflow.status).toBe(status);
      const members = groups[0]?.phases.flatMap((phase) => phase.members);
      expect(members?.map((agent) => agent.status)).toEqual([status, status, "completed"]);
      expect(members?.map((agent) => agent.completedAt)).toEqual([
        "2026-08-01T10:00:09.000Z",
        "2026-08-01T10:00:09.000Z",
        "2026-08-01T10:00:01.500Z",
      ]);
      expect(members?.[0]?.model).toBeNull();
      expect(members?.[0]?.effort).toBeNull();
      expect(members?.[0]?.speed).toBeUndefined();
    },
  );
});

describe("deriveWorkflowGroups over a dynamic workflow", () => {
  it("groups members under their phases and counts the run", () => {
    const groups = groupsOf([
      subagent({
        workflow: {
          name: "probe-wf",
          phases: [
            { index: 1, title: "Alpha" },
            { index: 2, title: "Beta" },
          ],
          agents: [
            member({ state: "completed" }),
            member({ index: 2, label: "alpha:two", state: "failed" }),
            member({ index: 3, label: "beta:one", phaseIndex: 2, phaseTitle: "Beta" }),
            member({
              index: 4,
              label: "beta:two",
              phaseIndex: 2,
              phaseTitle: "Beta",
              state: "queued",
            }),
          ],
        },
      }),
    ]);
    const group = groups[0];
    expect(group?.phases.map((phase) => [phase.title, phase.state])).toEqual([
      ["Alpha", "done"],
      ["Beta", "running"],
    ]);
    expect(group?.phases.map((phase) => phase.settledCount)).toEqual([2, 0]);
    expect(group?.phases.flatMap((phase) => phase.members)).toHaveLength(4);
    expect(group?.unphasedMembers).toEqual([]);
  });
});

describe("resolveWorkflowOpening", () => {
  const SCRIPT = '// probe\nexport const meta = { name: "probe-wf" };\nconst GROUPS = [];';
  const childThread = {
    id: ThreadId.make("child"),
    lineage: {
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("parent"),
    },
    creationSource: "provider" as const,
  };
  const coordinator = (workflow?: OrchestrationV2SubagentWorkflow) => ({
    ...subagent({
      title: "Run the alpha workflow",
      childThreadId: "child",
      ...(workflow === undefined ? {} : { workflow }),
    }),
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claude"),
  });
  const brief = (text: string, workflowScript?: boolean) => ({
    id: "message-1",
    role: "user",
    text,
    ...(workflowScript === undefined ? {} : { workflowScript }),
  });

  it("opens a marked thread with the coordinator's plan and members", () => {
    const opening = resolveWorkflowOpening({
      thread: childThread,
      messages: [brief(SCRIPT, true)],
      parentSubagents: [
        coordinator({
          name: "probe-wf",
          phases: [{ index: 1, title: "Alpha" }],
          agents: [member({ childThreadId: ThreadId.make("member-1") })],
        }),
      ],
    });
    expect(opening).toMatchObject({
      messageId: "message-1",
      script: SCRIPT,
      name: "probe-wf",
      description: "Run the alpha workflow",
    });
    expect(
      opening?.group?.phases.map((phase) => ({
        title: phase.title,
        members: phase.members.map((agent) => [agent.title, agent.status, agent.childThreadId]),
      })),
    ).toEqual([{ title: "Alpha", members: [["alpha:one", "running", "member-1"]] }]);
  });

  it("leaves an ordinary subagent thread and other threads alone", () => {
    expect(
      resolveWorkflowOpening({
        thread: childThread,
        messages: [brief("Audit the last five commits.")],
        parentSubagents: [coordinator()],
      }),
    ).toBeNull();
    expect(
      resolveWorkflowOpening({
        thread: {
          ...childThread,
          lineage: { ...childThread.lineage, relationshipToParent: null, parentThreadId: null },
        },
        messages: [brief(SCRIPT)],
        parentSubagents: null,
      }),
    ).toBeNull();
    expect(isWorkflowScriptMessage({ role: "user", text: "Explain `export const meta`." })).toBe(
      false,
    );
    expect(isWorkflowScriptMessage({ role: "assistant", text: SCRIPT })).toBe(false);
    expect(
      isWorkflowScriptMessage({ role: "user", text: `// a\r// b\u2028/* c\n * d */\r\n${SCRIPT}` }),
    ).toBe(true);
    expect(isWorkflowScriptMessage({ role: "user", text: "// export const meta = {}" })).toBe(
      false,
    );
    // Divider comments ahead of ordinary code must reject without catastrophic backtracking.
    const dividers = `${"/".repeat(40)}\n`.repeat(40);
    expect(isWorkflowScriptMessage({ role: "user", text: `${dividers}const x = 1;` })).toBe(false);
    expect(
      isWorkflowScriptMessage({ role: "user", text: `${"/**/".repeat(200)}const x = 1;` }),
    ).toBe(false);
  });
});

describe("promptTitle", () => {
  it("cuts a long prompt without splitting a flag or joined emoji", () => {
    expect(promptTitle(`${"x".repeat(75)}🇺🇸 and more`)).toBe(`${"x".repeat(75)}...`);
    expect(promptTitle(`${"x".repeat(72)}👨‍👩‍👧 and more`)).toBe(`${"x".repeat(72)}...`);
  });
});
