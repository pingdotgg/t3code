import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { CommandPaletteMessage, CommandPaletteNoDeps } from "./CommandPalette.ts";
import { sidebarProjectOf } from "./sidebar/sidebarLogic.ts";

const rtlProjectName = "مشروع تجريبي طويل جدا";

it.effect(
  "an RTL project name beside a command keeps its own direction, as apps/web (#60644)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
        open: true,
        primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
        projects: [
          sidebarProjectOf({
            id: ProjectId.make("proj-rtl"),
            environmentId: LOCAL_ENVIRONMENT_ID,
            title: rtlProjectName,
            workspaceRoot: "/workspace/rtl",
            defaultProvider: ProviderInstanceId.make("devReplay"),
            defaultModel: "showcase",
          }),
        ],
        threads: [],
        theme: "dark",
      });
      s.keepPending("theme")
        .keepPending("configs")
        .keepPending("finalPullRequests")
        .keepPending("favicons");
      s.subscription("clock", CommandPaletteMessage.Ticked({ now: "2026-12-20T12:00:00.000Z" }))
        .expect(
          Locator.inside(
            HtmlLocator.role("option", { name: /^Project settings/ }),
            Locator.text(rtlProjectName, { exact: false }),
          ),
        )
        .toHaveAttribute("dir", "rtl");
    }),
);
