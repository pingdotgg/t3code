import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Schema from "effect/Schema";
import * as Locator from "effect/ui/testing/Locator";
import * as Story from "effect/ui/testing/Story";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";

import { I18n } from "../../i18n/I18n.ts";

import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";

import {
  AcceptHandoffRequest,
  DeclineHandoffRequest,
  HandoffRequestCardMessage,
  LinkAndAcceptHandoffRequest,
  HandoffRequestCardNoDeps,
  RefreshHandoffOptions,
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
  scratchRoots: new Map(),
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
        .loaded("cloneAccess", [])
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

  it.effect("a Git thread can't move into the machine's No project folder, as apps/web's", () =>
    Effect.gen(function* () {
      const scratch = ProjectId.make("scratch");
      const s = yield* Story.make(ThreadHandoffDialogNoDeps, {
        ...dialogProps,
        projects: [
          {
            id: scratch,
            environmentId: studio,
            title: "No project",
            workspaceRoot: "/home/me/.t3/scratch",
            defaultProvider: null,
            defaultModel: null,
          },
        ],
        scratchRoots: new Map([[studio, "/home/me/.t3/scratch"]]),
      });
      s.loaded("options", [
        { ...option(studio, "Studio", "Pick a project there"), projectSelectionRequired: true },
      ])
        .loaded("cloneAccess", [])
        .send(ThreadHandoffDialogMessage.PickedProject({ value: scratch }))
        .send(ThreadHandoffDialogMessage.PressedMove())
        .check((current) => assert.deepStrictEqual(current.emitted, []));
    }),
  );

  it.effect("an archived clone there leaves the active one picked, as apps/web's", () =>
    Effect.gen(function* () {
      const repositoryIdentity = yield* decodeRepositoryIdentity({
        canonicalKey: "github.com/t3tools/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:t3tools/app.git",
        },
      });
      const project = (id: string, environmentId: EnvironmentId, archived?: boolean) => ({
        id: ProjectId.make(id),
        environmentId,
        title: "app",
        workspaceRoot: `/src/${id}`,
        defaultProvider: null,
        defaultModel: null,
        repositoryIdentity,
        ...(archived === undefined ? {} : { archived }),
      });
      const s = yield* Story.make(ThreadHandoffDialogNoDeps, {
        ...dialogProps,
        projects: [
          project("app", here),
          project("app-old", studio, true),
          project("app-studio", studio),
        ],
        sourceProjectId: ProjectId.make("app"),
      });
      s.loaded("options", [
        { ...option(studio, "Studio", "Pick a project there"), projectSelectionRequired: true },
      ])
        .loaded("cloneAccess", [])
        .send(ThreadHandoffDialogMessage.PressedMove())
        .emitted(
          ThreadHandoffDialogEvents.RequestedMove({
            environmentId: studio,
            label: "Studio",
            projectId: ProjectId.make("app-studio"),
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

const emptyShell = { projects: [], threads: [] };
const decodeRepositoryIdentity = Schema.decodeEffect(RepositoryIdentity);

describe("HandoffRequestCard", () => {
  it.effect("Move answers the agent's request on the machine it suggested", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HandoffRequestCardNoDeps, cardProps);
      s.loaded("options", [option(studio, "Studio"), option(laptop, "Laptop")])
        .loaded("links", [])
        .loaded("sourceShell", emptyShell)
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

  it.effect(
    "the machine picker and its answers sit together in one inner card, Move first, as apps/web (#53624)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(HandoffRequestCardNoDeps, cardProps);
        s.shared(I18n, { locale: "en" })
          .loaded("options", [option(laptop, "Laptop")])
          .loaded("links", [])
          .loaded("sourceShell", emptyShell)
          .expect(Locator.attr("data-handoff-move", ""))
          .toHaveText(/It moves with its conversation.*MoveNot now$/s);
      }),
  );

  it.effect(
    "opening the machine picker asks again, so a machine that answers now can take the move, as apps/web (#71278)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(HandoffRequestCardNoDeps, cardProps);
        s.loaded("options", [option(laptop, "Laptop", "Not answering right now.")])
          .loaded("links", [])
          .loaded("sourceShell", emptyShell)
          .send(HandoffRequestCardMessage.RequestedMachineSelect({ open: true }))
          .expectExact(RefreshHandoffOptions.make({ environmentId: here, threadId }))
          .resolve(RefreshHandoffOptions, Component.noop)
          .loaded("options", [option(laptop, "Laptop")])
          .send(HandoffRequestCardMessage.PressedMove())
          .expectExact(
            AcceptHandoffRequest.make({
              thread: { environmentId: here, threadId },
              environmentId: laptop,
              turnItemId: itemId,
            }),
          )
          .resolve(AcceptHandoffRequest, HandoffRequestCardMessage.SucceededAnswer());
      }),
  );

  it.effect("Not now declines the request", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HandoffRequestCardNoDeps, cardProps);
      s.loaded("options", [option(laptop, "Laptop")])
        .loaded("links", [])
        .loaded("sourceShell", emptyShell)
        .send(HandoffRequestCardMessage.PressedDecline())
        .expectExact(DeclineHandoffRequest.make({ threadId, turnItemId: itemId }))
        .resolve(DeclineHandoffRequest, HandoffRequestCardMessage.SucceededAnswer());
    }),
  );

  it.effect("a machine that isn't linked yet links first, then moves (Link and move)", () =>
    Effect.gen(function* () {
      const project = ProjectId.make("project-app");
      const s = yield* Story.make(HandoffRequestCardNoDeps, {
        ...cardProps,
        suggestedProjectId: project,
      });
      const machine = { environmentId: laptop, label: "Laptop", urls: ["https://laptop.ts.net"] };
      s.loaded("options", [option(studio, "Studio")])
        .loaded("links", [machine])
        .loaded("sourceShell", emptyShell)
        .send(HandoffRequestCardMessage.ChangedAccess({ access: "full-access" }))
        .send(HandoffRequestCardMessage.PressedMove())
        .expectExact(
          LinkAndAcceptHandoffRequest.make({
            thread: { environmentId: here, threadId },
            environmentId: laptop,
            projectId: project,
            turnItemId: itemId,
            machine,
            access: "full-access",
          }),
        )
        .resolve(LinkAndAcceptHandoffRequest, HandoffRequestCardMessage.SucceededAnswer());
    }),
  );

  it.effect("a machine without the project clones it there, then moves into the clone", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HandoffRequestCardNoDeps, {
        ...cardProps,
        suggestedEnvironmentId: studio,
      });
      const source = {
        id: ProjectId.make("project-app"),
        environmentId: here,
        title: "app",
        workspaceRoot: "/src/app",
        defaultProvider: null,
        defaultModel: null,
        repositoryIdentity: yield* decodeRepositoryIdentity({
          canonicalKey: "github.com/t3tools/app",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@github.com:t3tools/app.git",
          },
        }),
      };
      const thread = {
        id: threadId,
        environmentId: here,
        projectId: source.id,
        title: "Thread",
        status: "idle",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
        latestMessagePreview: null,
        hasPendingApproval: false,
        lastError: null,
      };
      const cloned = ProjectId.make("project-app-studio");
      s.loaded("options", [
        {
          ...option(studio, "Studio", "This project is not on Studio"),
          projectSelectionRequired: true,
        },
      ])
        .loaded("links", [])
        .loaded("sourceShell", { projects: [source], threads: [thread] })
        .loaded("targetShell", emptyShell)
        .loaded("cloneAccess", [studio])
        .loaded("targetConfig", serverConfig())
        .send(HandoffRequestCardMessage.PressedMove())
        .check((current) => assert.isTrue(current.model.cloning))
        .loaded("sourceConfig", serverConfig())
        .send(HandoffRequestCardMessage.ClonedProject({ projectId: cloned }))
        .expectExact(
          AcceptHandoffRequest.make({
            thread: { environmentId: here, threadId },
            environmentId: studio,
            projectId: cloned,
            turnItemId: itemId,
          }),
        )
        .resolve(AcceptHandoffRequest, HandoffRequestCardMessage.SucceededAnswer());
      assert.isFalse(s.model.cloning);
    }),
  );
});
