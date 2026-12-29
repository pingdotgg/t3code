import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DataProjectIconPicker } from "./DataProjectIconPicker.ts";

it.effect(
  "Enter in the icon search doesn't submit the Edit group form around it, as apps/web (#68187)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DataProjectIconPicker, {
        projectName: "Infra",
        current: null,
        forGroup: true,
        inline: true,
      });
      s.keydown(
        HtmlLocator.role("searchbox", { name: "Search Lucide icons" }),
        "Enter",
      ).expectDefaultPrevented();
    }),
);
