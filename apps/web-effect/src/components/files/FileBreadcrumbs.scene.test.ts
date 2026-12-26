import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FileBreadcrumbsEvents, FileBreadcrumbsNoDeps } from "./FileBreadcrumbs.ts";

it.effect("a file under a folder literally named ~ shows plain crumbs, as apps/web (#61666)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBreadcrumbsNoDeps, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      cwd: "/workspace/codething-mvp",
      projectName: "codething-mvp",
      relativePath: "./~/notes.txt",
      canNavigateFolder: true,
    });
    s.expect(HtmlLocator.role("button", { name: "." }))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "notes.txt" }))
      .toHaveAttribute("aria-current", "page")
      .click(HtmlLocator.role("button", { name: "~" }))
      .emitted(FileBreadcrumbsEvents.RequestedNavigateFolder({ path: "~" }));
  }),
);
