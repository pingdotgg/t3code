import { ProjectId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { sidebarProjectOf } from "./sidebarLogic.ts";
import { FolderHeader } from "./SidebarRows.ts";
import { SidebarMessage } from "./sidebarSchema.ts";
import { TitleWhenCutOff } from "../thread/mounts.ts";

const host = (pinned: boolean) =>
  Html.component({
    name: "FolderHeaderHost",
    model: Schema.Null,
    message: SidebarMessage,
  }).make({
    init: () => null,
    update: () => null,
    view: (h) =>
      h.ul.children(
        FolderHeader(
          h,
          mSource,
          {
            project: {
              ...sidebarProjectOf({
                id: ProjectId.make("proj-1"),
                environmentId: memoryEnvironmentId,
                title: "codething-mvp",
                workspaceRoot: "/work/codething-mvp",
                defaultProvider: null,
                defaultModel: null,
              }),
              pinned,
            },
            threads: [],
            collapsed: false,
            shown: [],
            hidden: [],
            canShowLess: false,
          },
          { movable: false, moveOver: false },
        ),
      ),
  });

it.effect("a pinned project's folder shows a pin icon, as apps/web", () =>
  Effect.gen(function* () {
    // The name measures whether it is cut off, for its hover title.
    const title = TitleWhenCutOff({ text: "codething-mvp" });
    const pinned = yield* HtmlScene.make(host(true), {});
    pinned.expectMount(title).expect(HtmlLocator.label("Pinned")).toExist();
    const unpinned = yield* HtmlScene.make(host(false), {});
    unpinned.expectMount(title).expect(HtmlLocator.label("Pinned")).toBeAbsent();
  }),
);
