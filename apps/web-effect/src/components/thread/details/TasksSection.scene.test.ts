import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { TasksSection } from "./TasksSection.ts";

it.effect("starts collapsed to the current step and expands to the whole list", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(TasksSection, {
      steps: [
        { id: "1", text: "Read the code", status: "completed", durationMs: 1_500 },
        { id: "2", text: "Write the fix", status: "running" },
        { id: "3", text: "Run the tests", status: "pending" },
      ],
    });
    const toggle = HtmlLocator.role("button", { name: "Expand tasks, 1 of 3 completed" });
    s.shared(I18n, { locale: "en" })
      .expect(HtmlLocator.role("heading", { name: "Tasks" }))
      .toExist()
      .expect(Locator.text("Write the fix"))
      .toExist()
      .expect(Locator.text("Read the code"))
      .toBeAbsent();

    s.click(toggle)
      .expect(HtmlLocator.role("button", { name: "Collapse tasks, 1 of 3 completed" }))
      .toExist()
      .expect(Locator.text("Read the code"))
      .toExist()
      .expect(Locator.text("Run the tests"))
      .toExist();
  }),
);
