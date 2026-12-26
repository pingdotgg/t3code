import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { ProviderModelsSection } from "./ProviderModelsSection";

const dialogs = vi.hoisted(() => ({ confirm: vi.fn<() => Promise<boolean>>() }));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs }) as never,
}));

function setup() {
  dialogs.confirm.mockReset().mockResolvedValue(true);
}

function section(props: Partial<ComponentProps<typeof ProviderModelsSection>>) {
  return (
    <ProviderModelsSection
      instanceId={ProviderInstanceId.make("claude")}
      driverKind={ProviderDriverKind.make("claude")}
      models={[]}
      customModels={[]}
      canManageCustomModels
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onChange={async () => true}
      onHiddenModelsChange={() => {}}
      onFavoriteModelsChange={() => {}}
      onToggleFavorite={() => {}}
      onModelOrderChange={() => {}}
      {...props}
    />
  );
}

it("keeps custom model drafts until they save, so a failed save can be retried", async () => {
  setup();
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  const addCustomModel = screen.getByRole("button", { name: "Add custom model" });
  const input = screen.getByRole("textbox");
  const add = screen.getByRole("button", { name: "Add", exact: true });

  await userEvent.click(addCustomModel);
  await userEvent.type(input, "my-model{Enter}");
  await expect.element(add).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(saves).toHaveLength(1);
  await act(() => saves[0]!(false));
  await expect.element(add).toBeEnabled();
  await expect.element(input).toHaveValue("my-model");

  await userEvent.click(add);
  await act(() => saves[1]!(true));
  await expect.element(input).not.toBeInTheDocument();

  // A save the user cancelled must not close the draft opened after it.
  await userEvent.click(addCustomModel);
  await userEvent.type(input, "other-model{Enter}");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(addCustomModel);
  await act(() => saves[2]!(true));
  await expect.element(add).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "More actions for kept-model" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Edit name and options" }));
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await expect.element(displayName).toHaveFocus();
  await userEvent.fill(displayName, "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[3]!(false));
  await expect.element(displayName).toHaveValue("Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[4]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

it("edits and removes a custom model the provider also lists, keeping its preferences", async () => {
  setup();
  const onChange = vi.fn(async () => true);
  const onFavoriteModelsChange = vi.fn();
  const onModelOrderChange = vi.fn();
  const entry = { slug: "listed-model", name: "Stale name", capabilities: null };
  await using screen = await render(
    section({
      onChange,
      onFavoriteModelsChange,
      onModelOrderChange,
      models: [{ ...entry, isCustom: false }],
      customModels: [entry],
      favoriteModels: [entry.slug],
      modelOrder: [entry.slug],
    }),
  );

  const actions = screen.getByRole("button", { name: "More actions for Stale name" });
  await userEvent.click(actions);
  await userEvent.click(page.getByRole("menuitem", { name: "Edit name and options" }));
  await expect
    .element(
      screen.getByText("Options saved here apply only if the provider stops listing it.", {
        exact: false,
      }),
    )
    .toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: "Display name" }), "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  expect(onChange).toHaveBeenLastCalledWith([{ ...entry, name: "Renamed" }]);

  await userEvent.click(actions);
  await userEvent.click(page.getByRole("menuitem", { name: "Remove" }));
  await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith([]));
  expect(dialogs.confirm).toHaveBeenCalledWith("Remove Stale name?", { variant: "destructive" });
  expect(onFavoriteModelsChange).not.toHaveBeenCalled();
  expect(onModelOrderChange).not.toHaveBeenCalled();
});

it("names the custom model field and links its error for screen readers", async () => {
  setup();
  await using screen = await render(section({}));
  await userEvent.click(screen.getByRole("button", { name: "Add custom model" }));
  const input = screen.getByRole("textbox", { name: "Model ID" });
  await expect.element(input).not.toHaveAttribute("aria-invalid", "true");

  await userEvent.type(input, "{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Enter a model ID.");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription("Enter a model ID.");
});
