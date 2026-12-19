import { assert, it } from "@effect/vitest";
import { OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { messagesFor } from "../../i18n/messages.ts";
import { resolveWorkflowOpening } from "./workflowOpening.ts";

const decodeSubagent = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2Subagent));
const threadId = ThreadId.make("thread-workflow");
const m = messagesFor(undefined);

const coordinator = decodeSubagent({
  id: "node-workflow",
  threadId: "thread-parent",
  runId: null,
  parentNodeId: "node-root",
  origin: "provider_native",
  createdBy: "agent",
  driver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  providerThreadId: null,
  childThreadId: threadId,
  nativeTaskRef: null,
  prompt: "export const meta = {}",
  title: "Audit the parser",
  model: null,
  status: "running",
  workflow: {
    name: "parser-audit",
    phases: [{ index: 0, title: "Read" }],
    agents: [
      { index: 0, label: "Lexer", state: "completed", phaseIndex: 0, result: "No issues" },
      { index: 1, label: "Grammar", state: "running", phaseIndex: 0, prompt: "Check the `rules`" },
    ],
  },
  result: null,
  startedAt: "2026-11-01T12:00:00.000Z",
  completedAt: null,
  updatedAt: "2026-11-01T12:00:05.000Z",
});

it("names the workflow from its coordinator row and lists each phase's agents", () => {
  const opening = resolveWorkflowOpening(
    {
      threadId,
      messageId: "msg-1",
      script: "export const meta = {}",
      parentSubagents: [coordinator],
    },
    m,
  );
  assert.deepStrictEqual(
    {
      title: opening.title,
      description: opening.description,
      agents: opening.agents,
      phases: opening.phases.map((phase) => ({
        title: phase.title,
        settled: phase.settledCount,
        members: phase.members.map((member) => [member.title, member.status, member.detail]),
      })),
    },
    {
      title: "parser-audit",
      description: "Audit the parser",
      agents: "2 agents · 1 working · 1 done",
      phases: [
        {
          title: "Read",
          settled: 1,
          members: [
            ["Lexer", "completed", "No issues"],
            ["Grammar", "running", "Check the rules"],
          ],
        },
      ],
    },
  );
});

it("opens on the script alone until the parent's rows load", () => {
  const opening = resolveWorkflowOpening(
    { threadId, messageId: "msg-1", script: "export const meta = {}", parentSubagents: null },
    m,
  );
  assert.deepStrictEqual([opening.title, opening.agents, opening.phases], ["Workflow", null, []]);
});
