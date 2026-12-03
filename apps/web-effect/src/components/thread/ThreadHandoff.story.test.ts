import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import {
  AcceptHandoffRequest,
  DeclineHandoffRequest,
  HandoffRequestCardMessage,
  HandoffRequestCardNoDeps,
  ThreadHandoffDialogEvents,
  ThreadHandoffDialogMessage,
  ThreadHandoffDialogNoDeps,
} from "./ThreadHandoff.ts";

const here = EnvironmentId.make("env-here");
const studio = EnvironmentId.make("env-studio");
const laptop = EnvironmentId.make("env-laptop");
const threadId = ThreadId.make("thread-1");
const itemId = TurnItemId.make("handoff-request-1");

const option = (environmentId: EnvironmentId, label: string, reason: string | null = null) => ({
  environmentId,
  label,
  projectId: null,
  reason,
});

const dialogProps = {
  thread: { environmentId: here, threadId },
  projects: [],
  sourceProjectId: null,
  machines: new Map(),
};

describe("ThreadHandoffDialog", () => {
  it.effect("Move takes the only machine that can take the thread, as apps/web's", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadHandoffDialogNoDeps, dialogProps);
      s.loaded("options", [option(studio, "Studio"), option(laptop, "Laptop", "Not reachable")])
        .send(ThreadHandoffDialogMessage.PressedMove())
        .emitted(
          ThreadHandoffDialogEvents.RequestedMove({ environmentId: studio, label: "Studio" }),
        );
    }),
  );

  it.effect("a machine that needs a project moves once one is picked", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadHandoffDialogNoDeps, dialogProps);
      const project = ProjectId.make("project-api");
      s.loaded("options", [
        {
          ...option(studio, "Studio", "Several projects there have this repository"),
          projectSelectionRequired: true,
          projectChoices: [
            { id: ProjectId.make("project-web"), title: "web", workspaceRoot: "/src/web" },
            { id: project, title: "api", workspaceRoot: "/src/api" },
          ],
        },
      ])
        .send(ThreadHandoffDialogMessage.PressedMove())
        .check((current) => assert.deepStrictEqual(current.emitted, []))
        .send(ThreadHandoffDialogMessage.PickedProject({ value: project }))
        .send(ThreadHandoffDialogMessage.PressedMove())
        .emitted(
          ThreadHandoffDialogEvents.RequestedMove({
            environmentId: studio,
            label: "Studio",
            projectId: project,
          }),
        );
    }),
  );
});

const cardProps = {
  environmentId: here,
  threadId,
  itemId,
  suggestedEnvironmentId: laptop,
  suggestedProjectId: null,
  canAnswer: true,
};

describe("HandoffRequestCard", () => {
  it.effect("Move answers the agent's request on the machine it suggested", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HandoffRequestCardNoDeps, cardProps);
      s.loaded("options", [option(studio, "Studio"), option(laptop, "Laptop")])
        .send(HandoffRequestCardMessage.PressedMove())
        .expectExact(
          AcceptHandoffRequest.make({
            thread: { environmentId: here, threadId },
            environmentId: laptop,
            turnItemId: itemId,
          }),
        )
        .resolve(
          AcceptHandoffRequest,
          HandoffRequestCardMessage.FailedAnswer({ message: "Laptop is offline" }),
        );
      assert.strictEqual(s.model.error, "Laptop is offline");
    }),
  );

  it.effect("Not now declines the request", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HandoffRequestCardNoDeps, cardProps);
      s.loaded("options", [option(laptop, "Laptop")])
        .send(HandoffRequestCardMessage.PressedDecline())
        .expectExact(DeclineHandoffRequest.make({ threadId, turnItemId: itemId }))
        .resolve(DeclineHandoffRequest, HandoffRequestCardMessage.SucceededAnswer());
    }),
  );
});
