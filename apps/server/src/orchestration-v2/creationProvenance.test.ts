import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

import { withCreationProvenance } from "./ThreadManagementService.ts";

it("stamps authoritative provenance and strips what only the server may claim", () => {
  const stamped = withCreationProvenance(
    {
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:provenance"),
      threadId: ThreadId.make("thread:provenance"),
      projectId: ProjectId.make("project:provenance"),
      title: "Provenance",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      // A client cannot claim a linked environment's origin, or a parent there.
      linkOrigin: { sessionId: "forged", label: "Somewhere else" },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:elsewhere"),
        threadId: ThreadId.make("thread:elsewhere"),
        title: "Somewhere else",
      },
      // A client's message goes through intake; only the server folds one into the creation.
      initialMessage: {
        messageId: MessageId.make("message:forged"),
        text: "Forged",
        attachments: [],
      },
      // Nor a workflow run it is a step of.
      workflowRun: {
        environmentId: EnvironmentId.make("environment:elsewhere"),
        runId: "run-1",
        workflow: "fix",
        step: "write",
      },
    },
    { createdBy: "user", creationSource: "web" },
  );

  assert.equal(stamped.type, "thread.create");
  assert.include(stamped, { createdBy: "user", creationSource: "web" });
  for (const forged of ["linkOrigin", "delegatedFrom", "initialMessage", "workflowRun"]) {
    assert.notProperty(stamped, forged);
  }
});
