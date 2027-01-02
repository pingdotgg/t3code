import * as Component from "effect/ui/Component";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadKey } from "@t3tools/client-runtime/state/entities";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../ui/index.ts";
import {
  AddPaletteProject,
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  RunPortForward,
} from "./CommandPalette.ts";
import { CommandPaletteEvents } from "./palette/commandPaletteSchema.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";
import { sidebarThreadOf } from "./sidebar/sidebarLogic.ts";

const props = {
  open: true,
  primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
  projects: [],
  threads: [],
  theme: "dark",
} as const;

const NOW = "2026-12-02T12:00:00.000Z";

const messageSearchArgs = (s: {
  readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }>;
}) => s.queryInfo.find((info) => info.name === "messages")?.args;

describe("CommandPalette", () => {
  it.effect("searches every connected environment's messages for two letters or more", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(
        CommandPaletteMessage.ReceivedEnvironments({
          environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true }],
        }),
      )
        .send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(CommandPaletteMessage.UpdatedQuery({ value: "a" }));
      assert.deepStrictEqual(messageSearchArgs(s), []);
      s.send(CommandPaletteMessage.UpdatedQuery({ value: " ab " })).keepPending("messages");
      assert.deepStrictEqual(messageSearchArgs(s), [
        { environmentId: LOCAL_ENVIRONMENT_ID, query: "ab" },
      ]);
      s.send(CommandPaletteMessage.UpdatedQuery({ value: ">ab" }));
      assert.deepStrictEqual(messageSearchArgs(s), []);
    }),
  );

  it.effect("a failure after the palette closed is a toast, not a hidden error", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, { ...props, open: false });
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.FailedPaletteOperation({ message: "Copy failed" }));
      assert.isNull(s.model.error);
      s.sent(
        Toast.Owner,
        Toast.add({
          id: "palette-command",
          variant: "error",
          title: "Unable to run command",
          description: "Copy failed",
        }),
      );
      s.send(CommandPaletteMessage.RestartedAgentSession()).sent(
        Toast.Owner,
        Toast.add({
          id: "palette-restart-agent-session",
          variant: "success",
          title: "Agent session will restart",
          description: "Your next message restarts the agent. This conversation is kept.",
        }),
      );
    }),
  );

  it.effect(
    "a picked or typed folder whose name ends in a space doesn't add its sibling, as apps/web",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(CommandPaletteNoDeps, props);
        s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
        s.send(
          CommandPaletteMessage.PickedProjectFolder({
            path: "/srv/demo /",
            environmentId: LOCAL_ENVIRONMENT_ID,
          }),
        ).sent(
          Toast.Owner,
          Toast.add({
            id: "palette-picked-folder",
            variant: "error",
            title: "Failed to add project",
            description:
              "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
          }),
        );
        assert.strictEqual(s.pending.length, 0);
        // A typed path to it is refused too, not trimmed to the sibling.
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true }],
          }),
        )
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "/srv/demo /" }))
          .loaded("browse", { parentPath: "/srv/demo ", entries: [] })
          .send(CommandPaletteMessage.PressedEnter({ primaryModifier: true }));
        assert.strictEqual(
          s.model.error,
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
        );
        assert.strictEqual(s.pending.length, 0);
      }),
  );

  it.effect("a workspace move that fails after leaving its thread is a toast", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, { ...props, open: false });
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(
        CommandPaletteMessage.SettledWorkspaceFolder({
          result: { _tag: "Failed", message: "Folder not found" },
        }),
      );
      assert.isNull(s.model.error);
      s.sent(
        Toast.Owner,
        Toast.add({
          id: "thread-workspace",
          variant: "error",
          title: "Could not change the workspace.",
          description: "Folder not found",
        }),
      );
    }),
  );

  it.effect(
    "a typed path browses its folders; Enter opens a highlighted one, Mod+Enter adds the path",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(CommandPaletteNoDeps, props);
        s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true }],
          }),
        )
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "/work/" }));
        assert.deepStrictEqual(s.queryInfo.find((info) => info.name === "browse")?.args, {
          environmentId: LOCAL_ENVIRONMENT_ID,
          partialPath: "/work/",
          cwd: null,
        });
        s.loaded("browse", {
          parentPath: "/work",
          entries: [{ name: "app", fullPath: "/work/app" }],
        });
        assert.strictEqual(s.model.activeIndex, -1);
        // The first move lands on "..", the next on the folder.
        s.send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
          .expectExact(HtmlCommand.ScrollIntoView)
          .resolve(HtmlCommand.ScrollIntoView, { found: true })
          .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
          .expectExact(HtmlCommand.ScrollIntoView)
          .resolve(HtmlCommand.ScrollIntoView, { found: true })
          .send(CommandPaletteMessage.PressedEnter({}))
          .expectExact(HtmlCommand.Focus)
          .resolve(HtmlCommand.Focus, { found: true });
        assert.strictEqual(s.model.query, "/work/app/");
        s.loaded("browse", { parentPath: "/work/app", entries: [] })
          .send(CommandPaletteMessage.UpdatedQuery({ value: "/work/" }))
          .loaded("browse", {
            parentPath: "/work",
            entries: [{ name: "app", fullPath: "/work/app" }],
          })
          .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
          .expectExact(HtmlCommand.ScrollIntoView)
          .resolve(HtmlCommand.ScrollIntoView, { found: true })
          .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
          .expectExact(HtmlCommand.ScrollIntoView)
          .resolve(HtmlCommand.ScrollIntoView, { found: true })
          .send(CommandPaletteMessage.PressedEnter({ primaryModifier: true }))
          .expectExact(
            AddPaletteProject.make({
              operation: SidebarOperation.AddProject({ workspaceRoot: "/work", title: "work" }),
              key: `${LOCAL_ENVIRONMENT_ID}\0/work`,
            }),
          );
        // A held Enter submits the folder again before the add replies; it adds once.
        s.keepPending(AddPaletteProject)
          .send(CommandPaletteMessage.PressedEnter({ primaryModifier: true }))
          .expectExact(AddPaletteProject);
        // Another folder submitted while the first add is in flight is the one that opens.
        s.send(CommandPaletteMessage.UpdatedQuery({ value: "/srv/" }))
          .loaded("browse", { parentPath: "/srv", entries: [] })
          .send(CommandPaletteMessage.PressedEnter({ primaryModifier: true }))
          .expectExact(AddPaletteProject, AddPaletteProject);
        const project = { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("work") };
        const latest = { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("srv") };
        s.resolve(
          AddPaletteProject,
          CommandPaletteMessage.AddedProject({ project, key: `${LOCAL_ENVIRONMENT_ID}\0/work` }),
        );
        // Opened from a group draft's project picker, the new thread keeps its group.
        const group = { id: "g1", name: "Launch" };
        s.props((current) => ({ ...current, addProjectGroup: group }));
        s.resolve(
          AddPaletteProject,
          CommandPaletteMessage.AddedProject({
            project: latest,
            key: `${LOCAL_ENVIRONMENT_ID}\0/srv`,
          }),
        ).emitted(
          CommandPaletteEvents.RequestedCreateThread({ project: latest, group }),
          CommandPaletteEvents.RequestedClose(),
        );
      }),
  );

  it.effect("a forwarded port's row stops it, and a new forward names its local address", () =>
    Effect.gen(function* () {
      const remote = EnvironmentId.make("devbox");
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(
          CommandPaletteMessage.ReceivedPortForwards({
            forwards: [{ environmentId: remote, remotePort: 3000, localPort: 3001 }],
          }),
        )
        .send(CommandPaletteMessage.PressedItem({ paletteItemId: "action:port-forwards" }))
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .send(CommandPaletteMessage.PressedItem({ paletteItemId: `port-forward:${remote}:3000` }))
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .send(CommandPaletteMessage.PressedItem({ paletteItemId: "port-forward:stop" }))
        .expectExact(RunPortForward.make({ environmentId: remote, port: 3000, stop: true }))
        .emitted(CommandPaletteEvents.RequestedClose())
        .resolve(RunPortForward, Component.noop);

      s.send(CommandPaletteMessage.ForwardedPort({ port: 5173, localPort: 5174 })).sent(
        Toast.Owner,
        Toast.add({
          id: "palette-port-forward:5173",
          variant: "success",
          title: "Forwarded port 5173",
          description: "Apps on this machine reach it at localhost:5174.",
        }),
      );
    }),
  );

  it.effect("a session that can't read folders browses nothing, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(
          CommandPaletteMessage.ReceivedBrowseAccess({
            environmentId: LOCAL_ENVIRONMENT_ID,
            readable: false,
          }),
        )
        .send(CommandPaletteMessage.UpdatedQuery({ value: "/work/" }));
      assert.isUndefined(s.queryInfo.find((info) => info.name === "browse")?.args);
    }),
  );

  it.effect(
    "searches each machine below its own older-settled cut, with its name, as apps/web",
    () =>
      Effect.gen(function* () {
        const remote = EnvironmentId.make("remote");
        const s = yield* Story.make(CommandPaletteNoDeps, {
          ...props,
          olderSettledCuts: [
            { environmentId: remote, cut: { before: "2026-11-20T00:00:00.000Z", count: 2 } },
          ],
        });
        s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [
              { id: LOCAL_ENVIRONMENT_ID, label: "Studio", primary: true },
              { id: remote, label: "Build box", primary: false },
            ],
            count: 2,
          }),
        )
          .keepPending("configs")
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "zebra" }))
          .keepPending("messagesAcross");
        assert.deepStrictEqual(s.queryInfo.find((info) => info.name === "messagesAcross")?.args, [
          { environmentId: LOCAL_ENVIRONMENT_ID, query: "zebra" },
          {
            environmentId: remote,
            query: "zebra",
            olderSettledBefore: "2026-11-20T00:00:00.000Z",
            environmentLabel: "Build box",
          },
        ]);
      }),
  );
  it.effect(
    "the pointer on the highlighted row holds message results while a slower machine answers, as apps/web (#63734)",
    () =>
      Effect.gen(function* () {
        const remote = EnvironmentId.make("remote");
        const row = (environmentId: EnvironmentId, id: string, title: string) =>
          sidebarThreadOf({
            id: ThreadId.make(id),
            environmentId,
            projectId: ProjectId.make("proj-1"),
            title,
            status: "idle",
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
            interactionMode: "default",
            runtimeMode: "full-access",
            branch: "main",
            updatedAt: "2026-12-01T00:00:00.000Z",
            latestMessagePreview: null,
            hasPendingApproval: false,
            lastError: null,
          });
        const own = row(LOCAL_ENVIRONMENT_ID, "own", "Try Effect UI");
        const theirs = row(remote, "theirs", "Port the sidebar");
        const s = yield* Story.make(CommandPaletteNoDeps, { ...props, threads: [own, theirs] });
        s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [
              { id: LOCAL_ENVIRONMENT_ID, label: "Studio", primary: true },
              { id: remote, label: "Build box", primary: false },
            ],
            count: 2,
          }),
        )
          .keepPending("configs")
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "zebra" }))
          .keepPending("messagesAcross");
        const [ownArgs, theirArgs] = s.queryInfo.find((info) => info.name === "messagesAcross")!
          .args as ReadonlyArray<unknown>;
        s.loaded("messagesAcross", theirArgs as never, {
          matches: [
            { thread: theirs.ref, snippet: "zebras", source: "user" as const, quality: 0.3 },
          ],
          threads: [],
        });
        // The pointer moves on the row the search already highlighted.
        s.send(CommandPaletteMessage.HoveredItem({ index: s.model.activeIndex }));
        assert.isTrue(s.model.messageOrder?.locked);
        s.loaded("messagesAcross", ownArgs as never, {
          matches: [{ thread: own.ref, snippet: "a zebra", source: "user" as const, quality: 1 }],
          threads: [],
        });
        assert.deepStrictEqual(s.model.messageOrder?.keys.slice(0, 1), [threadKey(theirs.ref)]);
      }),
  );
});
