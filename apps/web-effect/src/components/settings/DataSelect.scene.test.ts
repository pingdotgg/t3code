import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DataSelectComponent } from "./DataSelect.ts";

it.effect(
  "a right-to-left picked label keeps its opening words, as apps/web's project select",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DataSelectComponent, {
        label: "Project",
        value: "p1",
        choices: [
          { value: "p1", label: "مشروع T3 الرئيسي" },
          { value: "p2", label: "Docs" },
        ],
      });
      s.expect(Locator.text("مشروع T3 الرئيسي")).toHaveAttribute("dir", "rtl");
    }),
);
