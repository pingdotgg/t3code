import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../test/render";
import { SecretSourceInput } from "./SecretSourceInput";

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const sources = [
  { id: personal, kind: SecretProviderKind.make("one_password"), label: "Personal" },
  { id: work, kind: SecretProviderKind.make("one_password"), label: "Work" },
];

const reference = (screen: Screen) => screen.getByRole("textbox", { name: "API key reference" });

async function commitReference(screen: Screen, value: string) {
  await userEvent.clear(reference(screen));
  await userEvent.type(reference(screen), value);
  await userEvent.keyboard("{Enter}");
}

describe("SecretSourceInput", () => {
  it("rejects a reference 1Password cannot read", async () => {
    const onSecretChange = vi.fn();
    const onValidityChange = vi.fn();
    await using screen = await render(
      <>
        <p id="api-key-hint">Used for completions.</p>
        <SecretSourceInput
          aria-label="API key"
          aria-describedby="api-key-hint"
          value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
          sources={sources}
          onCommit={() => {}}
          onSecretChange={onSecretChange}
          onValidityChange={onValidityChange}
        />
      </>,
    );

    await commitReference(screen, "Private/OpenAI/credential");
    expect(onSecretChange).not.toHaveBeenCalled();
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
    await expect.element(reference(screen)).toHaveAttribute("aria-invalid", "true");
    await expect.element(reference(screen)).toHaveValue("Private/OpenAI/credential");
    await expect
      .element(reference(screen))
      .toHaveAccessibleDescription(
        "Used for completions. Use a 1Password reference like op://vault/item/field.",
      );
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Use a 1Password reference like op://vault/item/field.");
    await commitReference(screen, "op://Private/OpenAI/replacement");
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith({
      provider: personal,
      reference: "op://Private/OpenAI/replacement",
    });
    await expect.element(reference(screen)).toHaveAccessibleDescription("Used for completions.");
  });

  it("accepts a reference with the quotes 1Password's Copy Secret Reference adds", async () => {
    const onSecretChange = vi.fn();
    await using screen = await render(
      <SecretSourceInput
        aria-label="API key"
        value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
        sources={sources}
        onCommit={() => {}}
        onSecretChange={onSecretChange}
      />,
    );

    await commitReference(screen, '"op://Private/OpenAI/replacement"');
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith({
      provider: personal,
      reference: "op://Private/OpenAI/replacement",
    });
  });
});
