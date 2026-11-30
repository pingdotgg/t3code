import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import "~/index.css";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  update: vi.fn(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    targets: [{ environmentId: "env-a", projectId: null }],
  })) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ title, description, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));

import { BranchNamingSettings } from "./BranchNamingSettings";

function setup() {
  state.settings = { ...DEFAULT_SERVER_SETTINGS };
  state.update.mockReset();
}

it("commits the branch prefix on Enter while ignoring IME composition Enter", async () => {
  setup();
  await using screen = await render(<BranchNamingSettings />);
  const input = screen.getByLabelText("Branch prefix");

  await userEvent.fill(input, "feat/");
  await expect.element(input).toHaveFocus();

  const inputEl = input.element();
  inputEl.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
  );
  inputEl.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }),
  );
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toHaveFocus();
  expect(state.update).toHaveBeenCalledOnce();
  expect(state.update).toHaveBeenCalledWith({ branchNamePrefix: "feat/" });
});

it("does not save an unedited prefix on Enter and saves an empty prefix when cleared", async () => {
  setup();
  await using screen = await render(<BranchNamingSettings />);
  const input = screen.getByLabelText("Branch prefix");

  await userEvent.click(input);
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  await userEvent.fill(input, "");
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toHaveFocus();
  expect(state.update).toHaveBeenCalledOnce();
  expect(state.update).toHaveBeenCalledWith({ branchNamePrefix: "" });
});
