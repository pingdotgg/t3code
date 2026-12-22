import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the crumb's tooltip
import { TooltipEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import * as Tooltip from "../../ui/Tooltip.ts";
import { FileBreadcrumbsEvents, FileBreadcrumbsNoDeps } from "./FileBreadcrumbs.ts";

it.effect("a folder crumb asks to open its folder", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBreadcrumbsNoDeps, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      cwd: "/workspace/codething-mvp",
      projectName: "codething-mvp",
      relativePath: "src/app/main.ts",
      canNavigateFolder: true,
    });
    s.click(HtmlLocator.role("button", { name: "app" }))
      .emitted(FileBreadcrumbsEvents.RequestedNavigateFolder({ path: "src/app" }))
      .expect(HtmlLocator.role("button", { name: "main.ts" }))
      .toHaveAttribute("aria-current", "page");
  }),
);

it.effect("a folder crumb's path tooltip wraps at directory separators", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBreadcrumbsNoDeps, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      cwd: "/workspace/codething-mvp",
      projectName: "codething-mvp",
      relativePath: "src/app/main.ts",
      canNavigateFolder: true,
    });
    s.childEmit(Tooltip.Root, "crumb:src/app", TooltipEvents.RequestedOpen())
      .expect(Locator.text("src/", { exact: true }))
      .toExist()
      .expect(Locator.text("app", { exact: true }))
      .toExist();
  }),
);
