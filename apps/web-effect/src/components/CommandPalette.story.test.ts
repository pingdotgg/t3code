import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId } from "@t3tools/contracts";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { Toast } from "../ui/index.ts";
import {
  AddPaletteProject,
  CommandPaletteEvents,
  CommandPaletteMessage,
  CommandPaletteNoDeps,
} from "./CommandPalette.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";

const props = {
  open: true,
  primaryEnvironmentId: memoryEnvironmentId,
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
      s.keepPending("theme").keepPending("configs");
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
      s.keepPending("theme").keepPending("configs");
      s.send(
        CommandPaletteMessage.ReceivedEnvironments({
          environments: [{ id: memoryEnvironmentId, label: "Local", primary: true }],
        }),
      )
        .send(CommandPaletteMessage.Ticked({ now: NOW }))
        .send(CommandPaletteMessage.UpdatedQuery({ value: "a" }));
      assert.deepStrictEqual(messageSearchArgs(s), []);
      s.send(CommandPaletteMessage.UpdatedQuery({ value: " ab " })).keepPending("messages");
      assert.deepStrictEqual(messageSearchArgs(s), [
        { environmentId: memoryEnvironmentId, query: "ab" },
      ]);
      s.send(CommandPaletteMessage.UpdatedQuery({ value: ">ab" }));
      assert.deepStrictEqual(messageSearchArgs(s), []);
    }),
  );

  it.effect("a failure after the palette closed is a toast, not a hidden error", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, { ...props, open: false });
      s.keepPending("theme").keepPending("configs");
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

  it.effect("focus next workspace area closes the palette before moving focus", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommandPaletteNoDeps, props);
      s.keepPending("theme").keepPending("configs");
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
        s.keepPending("theme").keepPending("configs");
        s.send(
          CommandPaletteMessage.ReceivedEnvironments({
            environments: [{ id: memoryEnvironmentId, label: "Local", primary: true }],
          }),
        )
          .send(CommandPaletteMessage.Ticked({ now: NOW }))
          .send(CommandPaletteMessage.UpdatedQuery({ value: "/work/" }));
        assert.deepStrictEqual(s.queryInfo.find((info) => info.name === "browse")?.args, {
          environmentId: memoryEnvironmentId,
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
            }),
          );
        const project = { environmentId: memoryEnvironmentId, projectId: ProjectId.make("work") };
        s.resolve(AddPaletteProject, CommandPaletteMessage.AddedProject({ project })).emitted(
          CommandPaletteEvents.RequestedCreateThread({ project }),
          CommandPaletteEvents.RequestedClose(),
        );
      }),
  );
});
