import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { SecretRequestCard } from "./RequestCards.ts";

const row = {
  _tag: "SecretRequest" as const,
  id: TurnItemId.make("item-secret"),
  threadId: ThreadId.make("thread-1"),
  label: "OPENAI_API_KEY",
  reasonBefore: "Create a key at ",
  link: { href: "https://platform.openai.com/api-keys", host: "platform.openai.com" },
  reasonAfter: " to call the API.",
  outcome: "pending" as const,
  inputs: [{ key: "", label: "OPENAI_API_KEY", placeholder: "Value", secret: true }],
  privacyNote: "Stored on the server.",
  pending: true,
  statusLabel: "",
};

const testLayer = LayersFixtures.makeTestWith({ url: "/" }, TestGlobalEvents.layer);

it.effect(
  "a secret request names its link once inside the reason and its variable before the value, as apps/web (#53630, #53631, #53632)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(SecretRequestCard), row);
      yield* play
        .expect(HtmlLocator.role("link", { name: "platform.openai.com" }))
        .toHaveAttribute("href", "https://platform.openai.com/api-keys");
      yield* play.expect(Locator.text("Open platform.openai.com")).toBeAbsent();
      // The variable's name, the field's label, and its prefix before the value.
      yield* play.expect(Locator.text("OPENAI_API_KEY")).toHaveCount(2);
      yield* play.expect(HtmlLocator.label("OPENAI_API_KEY")).toHaveAttribute("type", "password");
      yield* play.expect(HtmlLocator.role("button", { name: "Save securely" })).toBeDisabled();
      yield* play.click(HtmlLocator.role("button", { name: "Show OPENAI_API_KEY" }));
      yield* play.expect(HtmlLocator.label("OPENAI_API_KEY")).toHaveAttribute("type", "text");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a finished secret request with a long name wraps, as apps/web (#53633)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(SecretRequestCard), {
      ...row,
      label: "A_VERY_LONG_SECRET_NAME_WITHOUT_ANY_SPACES_AT_ALL",
      pending: false,
      outcome: "saved",
      statusLabel: "Saved securely and kept private",
    });
    yield* play
      .expect(
        Locator.text(
          "A_VERY_LONG_SECRET_NAME_WITHOUT_ANY_SPACES_AT_ALL · Saved securely and kept private",
        ),
      )
      .toHaveAttribute("class", /wrap-anywhere/);
  }).pipe(Effect.provide(testLayer)),
);
