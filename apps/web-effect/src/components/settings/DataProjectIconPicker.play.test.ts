import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { DataProjectIconPicker } from "./DataProjectIconPicker.ts";

it.effect("an inline icon picker draws in place and reports each draft, as Edit group", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(DataProjectIconPicker), {
      projectName: "Launch",
      current: null,
      forGroup: true,
      inline: true,
    });
    yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    yield* play.expect(Locator.text("Save icon")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Monogram" }));
    yield* play.type(HtmlLocator.label("Letters"), "");
    assert.deepStrictEqual(play.root.emitted.at(-1), { _tag: "Changed", icon: null });
    yield* play.type(HtmlLocator.label("Letters"), "LA");
    const last = play.root.emitted.at(-1);
    assert.strictEqual(last?._tag, "Changed");
    assert.deepInclude(last?._tag === "Changed" ? last.icon : null, {
      kind: "monogram",
      text: "LA",
    });
  }).pipe(Effect.provide(LayersFixtures.makeTest())),
);

it.effect("Enter in the letters or custom emoji field saves the icon, as apps/web (#56374)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(DataProjectIconPicker), {
      projectName: "Launch",
      current: null,
    });
    yield* play.click(HtmlLocator.role("button", { name: "Monogram" }));
    yield* play.type(HtmlLocator.label("Letters"), "LA");
    yield* play.keydown(HtmlLocator.label("Letters"), "Enter");
    const picked = play.root.emitted.at(-1);
    assert.strictEqual(picked?._tag, "Picked");
    assert.deepInclude(picked?._tag === "Picked" ? picked.icon : null, {
      kind: "monogram",
      text: "LA",
    });

    yield* play.click(HtmlLocator.role("button", { name: "Emoji" }));
    yield* play.type(HtmlLocator.label("Custom emoji"), "🦊");
    yield* play.keydown(HtmlLocator.label("Custom emoji"), "Enter");
    const emoji = play.root.emitted.at(-1);
    assert.deepInclude(emoji?._tag === "Picked" ? emoji.icon : null, {
      kind: "emoji",
      emoji: "🦊",
    });
  }).pipe(Effect.provide(LayersFixtures.makeTest())),
);

it.effect(
  "the project icon dialog previews the icon beside a right-to-left name in its own direction, as apps/web (#56554)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(DataProjectIconPicker), {
        projectName: "مشروع الإطلاق",
        current: null,
      });
      yield* play.expect(Locator.text("مشروع الإطلاق")).toHaveAttribute("dir", "rtl");
    }).pipe(Effect.provide(LayersFixtures.makeTest())),
);
