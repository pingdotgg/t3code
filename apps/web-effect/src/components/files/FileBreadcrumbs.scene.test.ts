import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FileBreadcrumbsEvents, FileBreadcrumbsNoDeps } from "./FileBreadcrumbs.ts";

it.effect("a folder crumb asks to open its folder", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBreadcrumbsNoDeps, {
      environmentId: memoryEnvironmentId,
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
