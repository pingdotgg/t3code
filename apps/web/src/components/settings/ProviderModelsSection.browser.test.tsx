import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import "~/index.css";
import { act, render } from "../../../test/render";
import { ProviderModelsSection } from "./ProviderModelsSection";
import type { ServerProviderModel } from "@t3tools/contracts";
import { useState } from "react";
import { page } from "vite-plus/test/browser";
import { AppRouteModal } from "../AppRouteModal";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock(import("../../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

function setup() {
  const model: ServerProviderModel = {
    slug: "gpt-6-astra",
    name: "GPT 6 Astra",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [{ id: "high", label: "High", isDefault: true }],
          currentValue: "high",
        },
      ],
    },
  };
  return {
    instanceId: ProviderInstanceId.make("codex_work"),
    driverKind: ProviderDriverKind.make("codex"),
    models: [model],
    customModels: [],
    canManageCustomModels: true,
    hiddenModels: [],
    favoriteModels: [model.slug],
    modelOrder: [model.slug],
    onChange: vi.fn(async () => true),
    onHiddenModelsChange: vi.fn(),
    onFavoriteModelsChange: vi.fn(),
    onToggleFavorite: vi.fn(),
    onModelOrderChange: vi.fn(),
  };
}

it.each(
  ["codex", "claudeAgent", "cursor", "grok", "opencode", "pi", "muse", "fx", "acpRegistry"].flatMap(
    (driver) => ["gpt-6-astra", "team-astra"].map((slug) => ({ driver, slug })),
  ),
)(
  "saves a $driver provider model as an editable override using request ID $slug",
  async ({ driver, slug }) => {
    const props = setup();
    props.driverKind = ProviderDriverKind.make(driver);
    const capabilities = props.models[0]!.capabilities!;
    if (driver === "claudeAgent") {
      props.models[0] = {
        ...props.models[0]!,
        capabilities: {
          optionDescriptors: [
            ...(capabilities.optionDescriptors ?? []),
            {
              id: "contextWindow",
              label: "Context Window",
              type: "select",
              options: [{ id: "large", label: "Large", isDefault: true }],
              currentValue: "large",
            },
          ],
        },
      };
    }
    await using screen = await render(<ProviderModelsSection {...props} />);
    const edit = screen.getByRole("button", { name: "Edit gpt-6-astra", exact: true });
    expect(edit.query()).not.toBeNull();
    await userEvent.click(edit);
    await userEvent.fill(screen.getByRole("textbox", { name: "Request model ID (slug)" }), slug);
    await userEvent.fill(screen.getByRole("textbox", { name: "Display name" }), "Team Astra");
    await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));

    expect(props.onChange).toHaveBeenCalledWith([
      {
        slug,
        name: "Team Astra",
        capabilities:
          driver === "claudeAgent" && slug !== "gpt-6-astra"
            ? capabilities
            : props.models[0]!.capabilities,
      },
    ]);
    if (slug !== "gpt-6-astra") {
      expect(props.onHiddenModelsChange).toHaveBeenCalledWith(["gpt-6-astra"], ["gpt-6-astra"]);
      expect(props.onFavoriteModelsChange).toHaveBeenCalledWith([slug]);
      expect(props.onModelOrderChange).toHaveBeenCalledWith([slug]);
    } else {
      expect(props.onHiddenModelsChange).not.toHaveBeenCalled();
      expect(props.onFavoriteModelsChange).not.toHaveBeenCalled();
    }
  },
);

it("rejects another model's ID, cancels without saving, and prevents read-only editing", async () => {
  const props = setup();
  props.models.push({ ...props.models[0]!, slug: "other", name: "Other" });
  await using screen = await render(<ProviderModelsSection {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit gpt-6-astra", exact: true }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Request model ID (slug)" }), "other");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await expect.element(screen.getByText("That request model ID is already in use.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
  expect(props.onChange).not.toHaveBeenCalled();
  await screen.rerender(<ProviderModelsSection {...props} canManageCustomModels={false} />);
  expect(screen.getByRole("button", { name: "Edit gpt-6-astra", exact: true }).query()).toBeNull();
});

it("edits Antigravity names without changing account-owned IDs or options and resets overrides", async () => {
  const props = setup();
  props.driverKind = ProviderDriverKind.make("antigravity");
  await using screen = await render(<ProviderModelsSection {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit gpt-6-astra", exact: true }));
  await expect
    .element(screen.getByRole("textbox", { name: "Request model ID (slug)" }))
    .toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "Custom option", exact: true }).query()).toBeNull();
  await userEvent.fill(screen.getByRole("textbox", { name: "Display name" }), "Team model");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  const override = {
    slug: "gpt-6-astra",
    name: "Team model",
    capabilities: props.models[0]!.capabilities,
  };
  expect(props.onChange).toHaveBeenCalledWith([override]);
  await screen.rerender(<ProviderModelsSection {...props} customModels={[override]} />);
  await userEvent.click(screen.getByRole("button", { name: "Reset gpt-6-astra", exact: true }));
  expect(props.onChange).toHaveBeenLastCalledWith([]);
  expect(props.onFavoriteModelsChange).not.toHaveBeenCalled();
  expect(props.onModelOrderChange).not.toHaveBeenCalled();
});

function section(props: Partial<ComponentProps<typeof ProviderModelsSection>>) {
  return (
    <ProviderModelsSection
      instanceId={ProviderInstanceId.make("claude")}
      driverKind={ProviderDriverKind.make("claudeAgent")}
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

it("lists a favorite the provider no longer reports so it can be unstarred", async () => {
  const onToggleFavorite = vi.fn();
  await using screen = await render(
    section({ favoriteModels: ["retired-model"], onToggleFavorite }),
  );
  await screen.getByRole("button", { name: "Remove retired-model from favorites" }).click();
  expect(onToggleFavorite).toHaveBeenCalledWith("retired-model");
});

it("keeps favorite and order preferences until custom model removal succeeds", async () => {
  const model = { slug: "my-model", name: "My model", capabilities: null };
  const results: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => results.push(resolve));
  const onFavoriteModelsChange = vi.fn();
  const onModelOrderChange = vi.fn();
  await using screen = await render(
    section({
      onChange,
      models: [{ ...model, isCustom: true }],
      customModels: [model],
      favoriteModels: [model.slug],
      modelOrder: [model.slug],
      onFavoriteModelsChange,
      onModelOrderChange,
    }),
  );
  const remove = screen.getByRole("button", { name: "Remove my-model", exact: true });
  await remove.click();
  await act(() => results[0]!(false));
  expect(onFavoriteModelsChange).not.toHaveBeenCalled();
  expect(onModelOrderChange).not.toHaveBeenCalled();

  await remove.click();
  await act(() => results[1]!(true));
  expect(onFavoriteModelsChange).toHaveBeenCalledExactlyOnceWith([]);
  expect(onModelOrderChange).toHaveBeenCalledExactlyOnceWith([]);
});

it("keeps custom model drafts until they save, so a failed save can be retried", async () => {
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

  await userEvent.click(screen.getByRole("button", { name: "Edit kept-model", exact: true }));
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await userEvent.fill(displayName, "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[3]!(false));
  await expect.element(displayName).toHaveValue("Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[4]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

it("keeps changes typed while an earlier save succeeds", async () => {
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  await screen.getByRole("button", { name: "Edit kept-model", exact: true }).click();
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  const save = screen.getByRole("button", { name: "Save", exact: true });
  await userEvent.fill(displayName, "Submitted draft");
  await save.click();
  const modelId = screen.getByRole("textbox", { name: "Request model ID (slug)" });
  await userEvent.fill(modelId, "new-request-id");
  await act(() => saves[0]!(true));
  await expect.element(modelId).toHaveValue("new-request-id");
  await save.click();
  await act(() => saves[1]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

const models: ServerProviderModel[] = ["a", "b", "c", "d", "e"].map((id) => ({
  slug: `model-${id}`,
  name: `Model ${id.toUpperCase()}`,
  isCustom: false,
  capabilities: null,
}));

function StatefulModelsSection() {
  const [hiddenModels, setHiddenModels] = useState<ReadonlyArray<string>>(
    models.map((model) => model.slug),
  );
  return section({ models, hiddenModels, onHiddenModelsChange: setHiddenModels });
}

const rowSlugs = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-model-slug]"), (row) =>
    row.getAttribute("data-model-slug"),
  );

it("keeps a model in place when it is shown again after disabling all", async () => {
  await using screen = await render(<StatefulModelsSection />);
  const order = models.map((model) => model.slug);
  expect(rowSlugs(screen.container)).toEqual(order);

  const toggle = screen.getByRole("switch", { name: "Show Model C in the model picker" });
  await toggle.click();
  await expect.element(toggle).toBeChecked();

  expect(rowSlugs(screen.container)).toEqual(order);
});

it("regroups the list when all models are disabled and enabled again", async () => {
  await using screen = await render(<StatefulModelsSection />);
  const toggle = screen.getByRole("switch", { name: "Show Model C in the model picker" });
  await toggle.click();
  await expect.element(toggle).toBeChecked();

  await screen.getByRole("button", { name: "Disable all" }).click();
  await screen.getByRole("button", { name: "Enable all" }).click();
  await expect.element(toggle).toBeChecked();

  expect(rowSlugs(screen.container)).toEqual(models.map((model) => model.slug));
});

it("cancels adding or editing a custom model on Escape without closing Settings", async () => {
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using _screen = await render(
    <AppRouteModal label="Settings">
      {section({ models: [{ ...kept, isCustom: true }], customModels: [kept] })}
    </AppRouteModal>,
    { router: "/settings/providers" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });

  await userEvent.click(page.getByRole("button", { name: "Add custom model" }));
  const addInput = page.getByRole("textbox");
  await userEvent.type(addInput, "draft-model");
  await userEvent.keyboard("{Escape}");
  await expect.element(addInput).not.toBeInTheDocument();
  await expect.element(settings).toHaveAttribute("data-open");

  await userEvent.click(page.getByRole("button", { name: "Edit kept-model", exact: true }));
  const displayName = page.getByRole("textbox", { name: "Display name", exact: true });
  await userEvent.click(displayName);
  await expect.element(displayName).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(displayName).not.toBeInTheDocument();
  await expect.element(settings).toHaveAttribute("data-open");

  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
});

it("clears the model filter on Escape without closing Settings", async () => {
  const manyModels = Array.from({ length: 9 }, (_, index) => ({
    slug: `gpt-${index}`,
    name: `GPT ${index}`,
    isCustom: false,
    capabilities: null,
  }));
  await using _screen = await render(
    <AppRouteModal label="Settings">{section({ models: manyModels })}</AppRouteModal>,
    { router: "/settings/providers" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const filter = page.getByRole("textbox", { name: "Filter models" });
  await userEvent.type(filter, "gpt 1");
  for (const composition of [
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
  ]) {
    // Safari ends the composition just before the Escape keydown.
    await act(() => {
      filter.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      filter
        .element()
        .dispatchEvent(new KeyboardEvent("keydown", { ...composition, bubbles: true }));
    });
    await expect.element(filter).toHaveValue("gpt 1");
  }

  await userEvent.keyboard("{Escape}");
  await expect.element(filter).toHaveValue("");
  await expect.element(filter).toHaveFocus();
  // Holding Escape repeats the keydown, which must not also close Settings.
  await act(() => {
    filter
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true }));
  });
  await expect.element(settings).toHaveAttribute("data-open");

  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
});

it("saves the custom model editor on Enter in text inputs without affecting IME or buttons", async () => {
  const onChange = vi.fn(async () => true);
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  const edit = screen.getByRole("button", { name: "Edit kept-model", exact: true });
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await userEvent.click(edit);
  await userEvent.fill(displayName, "Renamed");
  for (const init of [{ isComposing: true, keyCode: 13 }, { keyCode: 229 }]) {
    await act(() => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init });
      displayName.element().dispatchEvent(event);
    });
  }
  expect(onChange).not.toHaveBeenCalled();
  await expect.element(displayName).toBeInTheDocument();
  (screen.getByRole("button", { name: "Cancel", exact: true }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(displayName).not.toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();

  await userEvent.click(edit);
  await userEvent.fill(displayName, "Renamed");
  await userEvent.keyboard("{Enter}");
  await expect.element(displayName).not.toBeInTheDocument();
  expect(onChange).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ slug: "kept-model", name: "Renamed" }),
  ]);
});

it("names the custom model field and links its error for screen readers", async () => {
  await using screen = await render(section({}));
  await userEvent.click(screen.getByRole("button", { name: "Add custom model" }));
  const input = screen.getByRole("textbox", { name: "Model ID" });
  await expect.element(input).not.toHaveAttribute("aria-invalid", "true");

  await userEvent.type(input, "{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Enter a model slug.");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription("Enter a model slug.");
});
