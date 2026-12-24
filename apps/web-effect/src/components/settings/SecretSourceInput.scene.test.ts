import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { SecretSourceInput, SecretSourceInputEvents } from "./SecretSourceInput.ts";

const personal = SecretProviderId.make("personal");
const sources = [
  {
    id: personal,
    kind: SecretProviderKind.make("one_password"),
    label: "Personal",
    config: { account: "my.1password.com" },
  },
];

it.effect("screen readers hear why a secret reference was rejected, as apps/web (#53460)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SecretSourceInput, {
      value: "",
      sources,
      label: "API key",
      id: "api-key",
      provider: personal,
    });
    const field = HtmlLocator.role("textbox", { name: "API key reference" });
    s.shared(I18n, { locale: "en" })
      .expect(field)
      .toHaveAttribute("aria-describedby", false)
      .change(field, "not a reference")
      .emitted(SecretSourceInputEvents.ChangedValidity({ valid: false }))
      .expect(field)
      .toHaveAttribute("aria-describedby", "api-key-reference-error")
      .expect(HtmlLocator.role("alert"))
      .toHaveAttribute("id", "api-key-reference-error");
  }),
);
