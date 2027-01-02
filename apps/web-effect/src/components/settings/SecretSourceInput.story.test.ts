import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import {
  CheckSecretSource,
  SecretSourceInput,
  SecretSourceInputEvents,
  SecretSourceInputMessage,
  SecretSourcePicker,
  SecretSourcePickerEvents,
} from "./SecretSourceInput.ts";

const personal = SecretProviderId.make("personal");
const sources = [
  {
    id: personal,
    kind: SecretProviderKind.make("one_password"),
    label: "Personal",
    config: { account: "my.1password.com" },
  },
];
const props = { value: "", sources, label: "API key", canCheck: true };

describe("SecretSourceInput", () => {
  it.effect("a reference applies once it is committed in the provider's syntax", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretSourceInput, props);
      s.send(SecretSourceInputMessage.PickedSource({ provider: personal })).emitted(
        SecretSourceInputEvents.ChangedValidity({ valid: false }),
      );

      s.send(SecretSourceInputMessage.CommittedReference({ value: "not a reference" })).emitted(
        SecretSourceInputEvents.ChangedValidity({ valid: false }),
      );
      assert.strictEqual(s.model.rejected, "not a reference");

      s.send(SecretSourceInputMessage.CommittedReference({ value: "op://vault/item/field" }))
        .emitted(SecretSourceInputEvents.ChangedValidity({ valid: true }))
        .emitted(
          SecretSourceInputEvents.ChangedSecret({
            secret: { provider: personal, reference: "op://vault/item/field" },
          }),
        );
      assert.isNull(s.model.pendingProvider);
    }),
  );

  it.effect("checks the saved reference and shows what the server said", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretSourceInput, {
        ...props,
        value: { provider: personal, reference: "op://vault/item/missing" },
      });
      s.send(SecretSourceInputMessage.PressedCheck()).expectExact(CheckSecretSource);
      // The Command's answer goes through its `Command.match` to `CompletedCheck`.
      s.resolve(CheckSecretSource, { _tag: "Failed", detail: "Item not found" });
      assert.deepStrictEqual(s.model.check?.state, { _tag: "Failed", detail: "Item not found" });
    }),
  );

  it.effect("an empty commit keeps a saved typed value", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretSourceInput, { ...props, configured: true });
      s.send(SecretSourceInputMessage.CommittedValue({ value: "" })).expectNone();
      s.send(SecretSourceInputMessage.CommittedValue({ value: "fake-token-123" })).emitted(
        SecretSourceInputEvents.CommittedValue({ value: "fake-token-123" }),
      );
    }),
  );

  it.effect("a caller-picked source commits a reference without its own picker", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretSourceInput, {
        ...props,
        showSource: false,
        provider: personal,
      });
      s.send(SecretSourceInputMessage.CommittedReference({ value: "op://vault/item/field" }))
        .emitted(SecretSourceInputEvents.ChangedValidity({ valid: true }))
        .emitted(
          SecretSourceInputEvents.ChangedSecret({
            secret: { provider: personal, reference: "op://vault/item/field" },
          }),
        );
    }),
  );
});

describe("SecretSourcePicker", () => {
  it.effect("reports the picked source to the caller", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SecretSourcePicker, { sources, label: "Value", provider: null });
      s.send({ _tag: "RequestedOpenPicker" })
        .send({ _tag: "PickedPickerSource", provider: personal })
        .emitted(SecretSourcePickerEvents.ChangedProvider({ provider: personal }));
      assert.isFalse(s.model.open);
    }),
  );
});
