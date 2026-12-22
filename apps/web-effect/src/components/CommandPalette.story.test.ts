import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../ui/index.ts";
import {
  AddPaletteProject,
  CommandPaletteEvents,
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  RunPortForward,
  withFavicon,
} from "./CommandPalette.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";
import { findForMessageMatch } from "./sidebar/messageFind.ts";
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
  it.effect("arrow keys scroll the row they move to into view", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
        .expectExact(HtmlCommand.ScrollIntoView);
      assert.strictEqual(s.model.activeIndex, 1);
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
        .send(CommandPaletteMessage.MovedSelection({ delta: -1 }))
        .expectExact(HtmlCommand.ScrollIntoView)
        .resolve(HtmlCommand.ScrollIntoView, { found: true });
      assert.strictEqual(s.model.activeIndex, 0);
    }),
  );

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

  it.effect("a picked folder whose name ends in a space doesn't add its sibling, as apps/web", () =>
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

  it.effect("focus next workspace area closes the palette before moving focus", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.Ticked({ now: NOW })).send(
        CommandPaletteMessage.PressedItem({ paletteItemId: "action:workspace-focus:1" }),
      );
      s.emitted(
        CommandPaletteEvents.RequestedClose(),
        CommandPaletteEvents.RequestedFocusWorkspaceArea({ backward: false }),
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

  it.effect("dragging a thread row out closes the palette, so a composer can take the drop", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
      s.send(CommandPaletteMessage.UpdatedQuery({ value: "review" }))
        .send(CommandPaletteMessage.StartedThreadDrag())
        .emitted(CommandPaletteEvents.RequestedClose());
      assert.strictEqual(s.model.query, "");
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

  it.effect("holds message rows in place once the selection moves, as apps/web", () =>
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
          branch: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
          latestMessagePreview: null,
          hasPendingApproval: false,
          lastError: null,
        });
      const own = row(LOCAL_ENVIRONMENT_ID, "own", "Try Effect UI");
      const theirs = row(remote, "theirs", "Port the sidebar");
      const start = Effect.gen(function* () {
        const s = yield* Story.make(CommandPaletteNoDeps, { ...props, threads: [own, theirs] });
        s.keepPending("theme").keepPending("configs").keepPending("finalPullRequests");
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [
              { id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true },
              { id: remote, label: "Build box", primary: false },
            ],
          }),
        )
          .keepPending("configs")
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "zebra" }))
          .keepPending("messagesAcross");
        const asked = (s.queryInfo.find((info) => info.name === "messagesAcross")?.args ??
          []) as ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly query: string }>;
        // The remote answers first, with a match inside a word.
        s.loaded(
          "messagesAcross",
          asked.find((args) => args.environmentId === remote)!,
          {
            matches: [
              { thread: theirs.ref, snippet: "zebras", source: "user" as const, quality: 0.3 },
            ],
            threads: [],
          },
        );
        return { s, ownArgs: asked.find((args) => args.environmentId === LOCAL_ENVIRONMENT_ID)! };
      });
      // This machine's whole-word match is better, and an older settled thread's title matches.
      const better = {
        matches: [{ thread: own.ref, snippet: "a zebra", source: "user" as const, quality: 1 }],
        threads: [
          {
            id: ThreadId.make("older"),
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: ProjectId.make("proj-1"),
            title: "Zebra crossing",
            status: "idle" as const,
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
            interactionMode: "default" as const,
            runtimeMode: "full-access" as const,
            branch: null,
            updatedAt: "2026-11-01T00:00:00.000Z",
            latestMessagePreview: null,
            hasPendingApproval: false,
            lastError: null,
            settled: true,
          },
        ],
      };

      // Untouched, the late better match ranks first.
      const free = yield* start;
      free.s.loaded("messagesAcross", free.ownArgs, better);
      assert.deepStrictEqual(free.s.model.messageOrder?.keys, [
        threadKey(own.ref),
        threadKey(theirs.ref),
      ]);

      // Once the selection moves, the rows already shown keep their places.
      const held = yield* start;
      held.s
        .send(CommandPaletteMessage.MovedSelection({ delta: 1 }))
        .expectExact(HtmlCommand.ScrollIntoView)
        .resolve(HtmlCommand.ScrollIntoView, { found: true });
      held.s.loaded("messagesAcross", held.ownArgs, better);
      assert.deepStrictEqual(held.s.model.messageOrder?.keys, [
        threadKey(theirs.ref),
        threadKey(own.ref),
      ]);

      // The older title match lands above the highlighted row; Enter still opens the highlighted one.
      held.s
        .send(CommandPaletteMessage.PressedEnter({}))
        .emitted(
          CommandPaletteEvents.SelectedThread({
            thread: theirs.ref,
            find: findForMessageMatch({ snippet: "zebras" }, "zebra"),
          }),
        )
        .emitted(CommandPaletteEvents.RequestedClose());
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
});

it("a grouped project with no icon of its own shows a nested checkout's, as apps/web", () => {
  const nested = ProjectId.make("nested");
  const root = {
    id: ProjectId.make("root"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    ref: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("root") },
    title: "acme",
    workspaceRoot: "/acme",
    defaultProvider: null,
    defaultModel: null,
    groupIconFallbacks: [
      { environmentId: LOCAL_ENVIRONMENT_ID, id: nested, workspaceRoot: "/acme/web" },
    ],
  };
  const favicons = new Map([
    [projectKey({ environmentId: LOCAL_ENVIRONMENT_ID, projectId: nested }), "/favicon/web.png"],
  ]);
  assert.strictEqual(withFavicon(root, favicons)?.faviconUrl, "/favicon/web.png");
  assert.strictEqual(
    withFavicon(root, new Map([...favicons, [projectKey(root.ref), "/favicon/root.png"]]))
      ?.faviconUrl,
    "/favicon/root.png",
  );
});
