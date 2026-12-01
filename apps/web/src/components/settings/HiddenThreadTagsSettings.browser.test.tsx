import { render } from "../../../test/render";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  targets: [] as Array<{
    environmentId: string;
    settings: { hiddenThreadTags: string[]; hideTaggedThreads: boolean };
  }>,
  updateSettings:
    vi.fn<(patch: ScopedSettingsPatch, options?: { onFailed?: () => void }) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    ...state.targets[0]?.settings,
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    targets: state.targets.map((target) => ({
      ...target,
      settings: { ...DEFAULT_SERVER_SETTINGS, ...target.settings },
    })),
  })) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ title, control, children }) => (
    <div>
      <span>{title}</span>
      {control}
      {children}
    </div>
  ),
}));

import { HiddenThreadTagsRows } from "./HiddenThreadTagsSettings";

describe("HiddenThreadTagsRows", () => {
  it("adds and removes hidden tags on top of edits that have not echoed back yet", async () => {
    state.targets = [
      {
        environmentId: "local",
        settings: { hiddenThreadTags: ["studio"], hideTaggedThreads: true },
      },
      {
        environmentId: "remote",
        settings: { hiddenThreadTags: ["private"], hideTaggedThreads: true },
      },
    ];
    state.updateSettings.mockReset();
    await using _screen = await render(<HiddenThreadTagsRows />, { router: false });

    await expect.element(page.getByRole("button", { name: "Remove tag private" })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Tag to hide" });
    await userEvent.fill(input, " review ");
    await userEvent.keyboard("{Enter}");
    expect(state.updateSettings).toHaveBeenLastCalledWith(
      { hiddenThreadTags: ["studio", "private", "review"] },
      expect.anything(),
    );
    await expect.element(input).toHaveValue("");

    // The add has not echoed back; removing builds on it instead of the saved list.
    await userEvent.click(page.getByRole("button", { name: "Remove tag studio" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith(
      { hiddenThreadTags: ["private", "review"] },
      expect.anything(),
    );

    await userEvent.fill(input, "private");
    await userEvent.click(page.getByRole("button", { name: "Add tag" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("private is already in the list.");
    expect(state.updateSettings).toHaveBeenCalledTimes(2);
  });

  it("turns the tag filter off with its switch", async () => {
    state.targets = [
      {
        environmentId: "local",
        settings: { hiddenThreadTags: ["studio"], hideTaggedThreads: true },
      },
    ];
    state.updateSettings.mockReset();
    await using _screen = await render(<HiddenThreadTagsRows />, { router: false });

    await userEvent.click(page.getByRole("switch", { name: "Hide tagged threads" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({ hideTaggedThreads: false });
  });
});
