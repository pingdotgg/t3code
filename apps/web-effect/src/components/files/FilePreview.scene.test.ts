import { Component } from "effect/ui";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the editor menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PersistStoredValue } from "../../lib/storage.ts";
import { DraftReviewComments } from "../composer/reviewComments.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FilePreviewNoDeps } from "./FilePreview.ts";
import { OpenRemoteEditorUrl } from "./remoteOpen.ts";

const props = {
  environmentId: memoryEnvironmentId,
  cwd: "/home/julius/codething-mvp",
  projectName: "codething-mvp",
  relativePath: "src/math.ts",
  theme: "dark",
  editor: "cursor",
  revealLine: 0,
  explorerOpen: false,
  commentable: false,
} as const;

it.effect("a remote environment opens the file over SSH in this machine's editor", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, props);
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig({ availableEditors: ["cursor"] }))
      .loaded("remoteOpen", {
        state: {
          mode: "remote-links",
          host: { kind: "ssh-alias", host: "sol", username: "julius" },
        },
        label: "sol",
      })
      .loaded("remoteEditors", ["vscode"])
      .keepPending("file")
      .keepPending("writeAccess")
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "Cursor" }))
      .toBeAbsent()
      .expect(HtmlLocator.role("menuitem", { name: "Opens over SSH. Needs your key on sol" }))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Open file in preferred editor" }));
    assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
      url: "vscode://vscode-remote/ssh-remote+julius%40sol/home/julius/codething-mvp/src/math.ts:1:1",
    });
    s.resolve(OpenRemoteEditorUrl, true)
      .resolve(PersistStoredValue, Component.noop)
      .resolve(PersistStoredValue, Component.noop)
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "Opens over SSH. Needs your key on sol" }))
      .toBeAbsent();
  }),
);

it.effect("a remote environment with no SSH route says so instead of listing editors", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, props);
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig({ availableEditors: ["cursor"] }))
      .loaded("remoteOpen", { state: { mode: "remote-unavailable" }, label: "sol" })
      .loaded("remoteEditors", ["vscode"])
      .keepPending("file")
      .keepPending("writeAccess")
      .expect(HtmlLocator.role("button", { name: "Open file in preferred editor" }))
      .toBeDisabled()
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "No SSH route to sol" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toBeAbsent();
  }),
);
