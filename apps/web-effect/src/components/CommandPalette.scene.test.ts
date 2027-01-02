import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import {
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  RunPaletteOperations,
} from "./CommandPalette.ts";
import * as Component from "effect/ui/Component";
import { sidebarProjectOf } from "./sidebar/sidebarLogic.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { currentPlatform, DEFAULT_RESOLVED_KEYBINDINGS } from "../lib/keybindings.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";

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

it.effect("holding the pin shortcut pins the highlighted project once, as apps/web (#70190)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
      open: true,
      primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
      projects: [
        sidebarProjectOf({
          id: ProjectId.make("proj-pin"),
          environmentId: LOCAL_ENVIRONMENT_ID,
          title: "Pinnable",
          workspaceRoot: "/workspace/pinnable",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        }),
      ],
      threads: [],
      theme: "dark",
    });
    // Pinning a project needs its server's project organization.
    s.keepPending("theme")
      .loaded(
        "configs",
        { environmentId: LOCAL_ENVIRONMENT_ID },
        {
          ...serverConfig({ environment: { capabilities: { projectOrganization: true } } }),
          keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
        },
      )
      .keepPending("finalPullRequests")
      .keepPending("favicons");
    const mac = isMacPlatform(currentPlatform());
    const pin = { shift: true, meta: mac, ctrl: !mac };
    const pins = () =>
      s.pending.filter((pending) => pending.command.name === "commandPalette/RunPaletteOperations")
        .length;
    s.subscription("clock", CommandPaletteMessage.Ticked({ now: "2026-12-20T12:00:00.000Z" }));
    s.type(HtmlLocator.role("combobox"), "Pinnable").keydown(
      HtmlLocator.role("combobox"),
      "p",
      pin,
    );
    assert.strictEqual(pins(), 1);
    s.keydown(HtmlLocator.role("combobox"), "p", { ...pin, repeat: true }).expectDefaultPrevented();
    assert.strictEqual(pins(), 1);
    s.resolve(RunPaletteOperations, Component.noop);
  }),
);
