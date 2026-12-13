import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { providerClients } from "./providerDriverMeta";

it("shows BYOK installation and folds Claude runtime settings by default", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  await using screen = await render(
    <ProviderInstanceCard
      instanceId={ProviderInstanceId.make("claude-byok")}
      instance={{
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { setupMode: "managed", customModelsOnly: true },
      }}
      driverOption={undefined}
      liveProvider={undefined}
      mode="editor"
      setup={<button type="button">Install Claude</button>}
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onUpdate={vi.fn()}
      onHiddenModelsChange={vi.fn()}
      onFavoriteModelsChange={vi.fn()}
      onToggleFavorite={vi.fn()}
      onModelOrderChange={vi.fn()}
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Install Claude" })).toBeVisible();
  const runtime = screen.getByRole("button", { name: "Advanced settings", exact: true });
  await expect.element(runtime).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(runtime);
  await expect.element(runtime).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Driver", { exact: true })).toBeVisible();
  await userEvent.click(runtime);
  await expect.element(runtime).toHaveAttribute("aria-expanded", "false");
});

it("discards a model draft when the instance switches connections", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const instanceId = ProviderInstanceId.make("codex-switch");
  const driver = ProviderDriverKind.make("codex");
  const onUpdate = vi.fn(async () => true);
  const view = (connectionMode: "existing" | "chatgpt", name: string) => (
    <ProviderInstanceCard
      instanceId={instanceId}
      instance={{ driver, config: { connectionMode, customModels: [{ slug: "shared-id", name }] } }}
      driverOption={providerClients.get(driver)}
      liveProvider={undefined}
      mode="editor"
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onUpdate={onUpdate}
      onHiddenModelsChange={vi.fn()}
      onFavoriteModelsChange={vi.fn()}
      onToggleFavorite={vi.fn()}
      onModelOrderChange={vi.fn()}
    />
  );
  await using screen = await render(view("existing", "Local model"));
  const edit = screen.getByRole("button", { name: "Edit shared-id", exact: true });
  const name = screen.getByRole("textbox", { name: "Display name", exact: true });
  await edit.click();
  await userEvent.fill(name, "Unsaved local draft");

  await screen.rerender(view("chatgpt", "Account model"));
  await expect.element(name).not.toBeInTheDocument();
  expect(onUpdate).not.toHaveBeenCalled();

  await edit.click();
  await expect.element(name).toHaveValue("Account model");
});

it("edits display name and accent color from the header, keeps usage access in Connection, and folds environment variables under Advanced settings", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const instanceId = ProviderInstanceId.make("codex-header");
  const driver = ProviderDriverKind.make("codex");
  const onUpdate = vi.fn(async () => true);

  await using screen = await render(
    <ProviderInstanceCard
      instanceId={instanceId}
      instance={{ driver, displayName: "Codex", usageAccess: "denied" }}
      driverOption={providerClients.get(driver)}
      liveProvider={undefined}
      mode="editor"
      account={<div>Account controls</div>}
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onUpdate={onUpdate}
      onHiddenModelsChange={vi.fn()}
      onFavoriteModelsChange={vi.fn()}
      onToggleFavorite={vi.fn()}
      onModelOrderChange={vi.fn()}
    />,
  );

  // Display name row is removed; editing happens inline in the header only after clicking edit.
  await expect
    .element(screen.getByRole("textbox", { name: "Display name" }))
    .not.toBeInTheDocument();

  // Usage access lives in the Connection section.
  const connectionSection = screen
    .getByRole("heading", { name: "Connection", exact: true })
    .element()
    .closest("section")!;
  expect(connectionSection.textContent).toContain("Usage access");
  await userEvent.click(screen.getByRole("switch", { name: "Usage access for Codex" }));
  expect(onUpdate).toHaveBeenLastCalledWith({
    driver,
    displayName: "Codex",
    usageAccess: "allowed",
  });

  // Environment variables live under folded Advanced settings instead of a separate Environment section.
  await expect
    .element(screen.getByRole("heading", { name: "Environment", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Add variable" }))
    .not.toBeInTheDocument();
  const advanced = screen.getByRole("button", { name: "Advanced settings", exact: true });
  await userEvent.click(advanced);
  await expect.element(screen.getByRole("button", { name: "Add variable" })).toBeVisible();

  // Clicking the header edit button edits both name and color and commits them together on Save.
  await userEvent.hover(screen.getByRole("heading", { name: "Codex", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "Edit name and color for Codex" }));
  const nameInput = screen.getByRole("textbox", { name: "Display name", exact: true });
  await expect.element(nameInput).toHaveValue("Codex");
  await userEvent.fill(nameInput, "Codex Work");
  await userEvent.click(screen.getByRole("button", { name: "Add accent color for Codex Work" }));
  await userEvent.click(screen.getByRole("button", { name: "Add color", exact: true }));
  await expect.element(nameInput).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));

  expect(onUpdate).toHaveBeenLastCalledWith({
    driver,
    displayName: "Codex Work",
    accentColor: "#2563eb",
    usageAccess: "denied",
  });
  await expect.element(nameInput).not.toBeInTheDocument();

  // Escape discards unsaved header edits.
  onUpdate.mockClear();
  await userEvent.hover(screen.getByRole("heading", { name: "Codex", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "Edit name and color for Codex" }));
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Display name", exact: true }),
    "Discarded name",
  );
  await userEvent.keyboard("{Escape}");
  await expect
    .element(screen.getByRole("textbox", { name: "Display name" }))
    .not.toBeInTheDocument();
  expect(onUpdate).not.toHaveBeenCalled();
});
