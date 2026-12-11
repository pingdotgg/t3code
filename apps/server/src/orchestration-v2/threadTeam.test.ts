import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { threadTeamBrief } from "./threadTeam.ts";

const rootLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make("lead"),
};
const team = [
  {
    instanceId: ProviderInstanceId.make("antigravity_work"),
    model: "gemini-carbon",
    options: [{ id: "thinkingLevel", value: "high" }],
  },
  { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
];
const names = (instanceId: ProviderInstanceId) =>
  instanceId === "antigravity_work" ? "Antigravity - Work" : undefined;

describe("threadTeamBrief", () => {
  it("gives the lead each member's name and exact delegate_task target", () => {
    const brief = threadTeamBrief({ team, lineage: rootLineage }, names);
    assert.include(
      brief,
      '- Antigravity - Work · gemini-carbon: {"providerInstanceId":"antigravity_work","model":"gemini-carbon","options":[{"id":"thinkingLevel","value":"high"}]}',
    );
    assert.include(brief, '- codex · gpt-5.4: {"providerInstanceId":"codex","model":"gpt-5.4"}');
  });

  it("leaves out threads without a team and the agents a lead starts", () => {
    assert.isUndefined(threadTeamBrief({ team: [], lineage: rootLineage }, names));
    assert.isUndefined(
      threadTeamBrief(
        {
          team,
          lineage: {
            parentThreadId: ThreadId.make("lead"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("lead"),
          },
        },
        names,
      ),
    );
  });
});

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === threadId),
    Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
    Stream.filter(
      (projection: OrchestrationV2ThreadProjection) =>
        projection.runs.length > 0 && projection.runs.every((run) => run.status === "completed"),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  );

it.effect("sends the brief with a turn of a thread that has a team", () =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const threadId = ThreadId.make("thread:team");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-team-thread"),
        threadId,
        projectId: ProjectId.make("project:team"),
        title: "Team",
        modelSelection,
        team,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("ask-team"),
        threadId,
        messageId: MessageId.make("ask-team"),
        text: "Build the login page.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* idle(orchestrator, threadId);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-team" },
          ProviderAdapterRegistry.layerSingle(
            makeCapturingCodexAdapter(captured, { response: "Done.", modelSelection }),
          ),
          { databaseLayer: SqlitePersistence.layerMemory },
        ),
      ),
    );

    const [turn] = yield* Ref.get(captured);
    assert.match(turn?.text ?? "", /^Build the login page\.\n\n<k2_team>\n/);
    assert.include(
      turn?.text,
      '- codex · gpt-5.4: {"providerInstanceId":"codex","model":"gpt-5.4"}',
    );
  }),
);
