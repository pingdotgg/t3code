import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import {
  AuthProvidersManageScope,
  SecretProviderId,
  SecretProviderKind,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HtmlCommand } from "effect/ui/html";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  AnswerSecret,
  SecretCardMessage,
  SecretFieldRef,
  SecretRequestCard,
} from "./RequestCards.ts";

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
  privacyLabel: "Hidden from agent",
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

it.effect(
  "a secret request keeps its header on one line, its privacy note behind a short label, as apps/web (#55206)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(SecretRequestCard), row);
      const privacy = HtmlLocator.role("button", { name: "Hidden from agent" });
      yield* play.expect(privacy).toHaveAttribute("aria-describedby", /privacy/);
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      yield* play.click(privacy);
      yield* play
        .expect(HtmlLocator.role("dialog", { name: "OPENAI_API_KEY" }))
        .toHaveText(/Stored on the server\./);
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

it.effect(
  "a click on the secret request card focuses its first empty field, as apps/web's SecretRequestCard",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretRequestCard, {
        ...row,
        inputs: [
          { key: "user", label: "User", placeholder: "", secret: false },
          { key: "pass", label: "Password", placeholder: "", secret: true },
        ],
      });
      s.send(SecretCardMessage.UpdatedValue({ key: "user", value: Redacted.make("me") })).send(
        SecretCardMessage.ClickedCard(),
      );
      s.expectExact(HtmlCommand.Focus)
        .check((current) =>
          assert.deepStrictEqual(
            current.pending.map(({ command }) => JSON.stringify(command.args)),
            [JSON.stringify({ ref: SecretFieldRef.at("1") })],
          ),
        )
        .resolve(HtmlCommand.Focus, { found: true });
    }),
);

it.effect(
  "a secret request answers with a secret provider reference, as apps/web's SecretRequestCard",
  () =>
    Effect.gen(function* () {
      const vault = SecretProviderId.make("work-vault");
      const config = ServerConfigFixtures.serverConfig({
        featureFlags: { secretProviders: true },
        secretRequestReferences: true,
        settings: {
          secretProviders: {
            [vault]: {
              kind: SecretProviderKind.make("one_password"),
              label: "Work vault",
              config: { account: "my" },
            },
          },
        },
      });
      const s = yield* Story.make(SecretRequestCard, {
        ...row,
        environmentId: memoryEnvironmentId,
      });
      s.loaded("config", config).loaded("grants", {
        authenticated: true,
        scopes: [AuthProvidersManageScope],
        failed: false,
      });
      s.send(SecretCardMessage.PickedSource({ provider: vault }))
        .send(SecretCardMessage.UpdatedReference({ value: "not a reference" }))
        .send(SecretCardMessage.PressedSave());
      assert.strictEqual(s.model.error, "Use a 1Password reference like op://vault/item/field.");
      s.send(SecretCardMessage.UpdatedReference({ value: "op://vault/item/field" }))
        .send(SecretCardMessage.PressedSave())
        .expectExact(
          AnswerSecret.make({
            threadId: row.threadId,
            turnItemId: row.id,
            values: null,
            reference: { provider: vault, reference: "op://vault/item/field" },
          }),
        )
        .resolve(AnswerSecret, SecretCardMessage.SucceededAnswer());
      assert.strictEqual(s.model.reference, "");
    }),
);

it.effect(
  "a secret field holding only whitespace still takes a composer paste, as apps/web (#61064)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretRequestCard, row);
      s.send(SecretCardMessage.UpdatedValue({ key: "", value: Redacted.make("   ") })).send(
        SecretCardMessage.PastedValue({ value: Redacted.make("sk-test-dummy-value") }),
      );
      assert.strictEqual(Redacted.value(s.current.model.values[""]!), "sk-test-dummy-value");
      s.expectExact(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true });
    }),
);
