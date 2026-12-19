import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { readSeenSettingIds, SEEN_SETTING_IDS_STORAGE_KEY } from "./newSettings.logic";
import { SettingsRow } from "./settingsLayout";
import { ALL_TRACKABLE_SETTING_IDS } from "./settingsSearch";
import { NewSettingsVisitProvider } from "./useNewSettings";

function seedSeenWithout(unseenIds: ReadonlyArray<string>) {
  const unseen = new Set(unseenIds);
  const seen = ALL_TRACKABLE_SETTING_IDS.filter((id) => !unseen.has(id));
  window.localStorage.setItem(SEEN_SETTING_IDS_STORAGE_KEY, JSON.stringify(seen));
}

describe("NewSettingsVisitProvider and useNewSettingIndicator", () => {
  it("keeps dots visible on the page, commits observed settings on leave, and keeps folded settings unseen until expanded", async () => {
    seedSeenWithout(["word-wrap", "response-streaming"]);

    await using screen = await render(
      <NewSettingsVisitProvider pathname="/settings/chat">
        <div data-settings-page-scroll className="h-96 overflow-y-auto">
          <SettingsRow id="word-wrap" title="Word wrap" />
          <FoldedSettingsSection id="folded-group" title="More options">
            <SettingsRow id="response-streaming" title="Response streaming" />
          </FoldedSettingsSection>
        </div>
      </NewSettingsVisitProvider>,
    );

    const wordWrapRow = screen.container.querySelector<HTMLElement>("#word-wrap")!;
    expect(wordWrapRow.getAttribute("data-new-setting")).toBe("true");
    expect(wordWrapRow.querySelector("[data-new-setting-dot]")).not.toBeNull();

    // Observed in the viewport, yet the dot stays visible while remaining on the page.
    await vi.waitFor(() => {
      expect(wordWrapRow.getAttribute("data-new-setting-observed")).toBe("true");
      expect(wordWrapRow.getAttribute("data-new-setting")).toBe("true");
      expect(readSeenSettingIds()).not.toContain("word-wrap");
    });

    // Leave the page: only the visible "word-wrap" setting is committed; folded "response-streaming" stays unseen.
    await screen.rerender(
      <NewSettingsVisitProvider pathname="/settings/general">
        <div data-settings-page-scroll className="h-96 overflow-y-auto" />
      </NewSettingsVisitProvider>,
    );

    await vi.waitFor(() => {
      expect(readSeenSettingIds()).toContain("word-wrap");
      expect(readSeenSettingIds()).not.toContain("response-streaming");
    });

    // Return to the page: "word-wrap" no longer has a dot; expanding the fold reveals "response-streaming".
    await screen.rerender(
      <NewSettingsVisitProvider pathname="/settings/chat">
        <div data-settings-page-scroll className="h-96 overflow-y-auto">
          <SettingsRow id="word-wrap" title="Word wrap" />
          <FoldedSettingsSection id="folded-group" title="More options">
            <SettingsRow id="response-streaming" title="Response streaming" />
          </FoldedSettingsSection>
        </div>
      </NewSettingsVisitProvider>,
    );

    expect(
      screen.container.querySelector<HTMLElement>("#word-wrap")!.getAttribute("data-new-setting"),
    ).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "More options" }));

    await vi.waitFor(() => {
      const streamingRow = screen.container.querySelector<HTMLElement>("#response-streaming");
      expect(streamingRow?.getAttribute("data-new-setting")).toBe("true");
      expect(streamingRow?.getAttribute("data-new-setting-observed")).toBe("true");
      expect(streamingRow?.querySelector("[data-new-setting-dot]")).not.toBeNull();
    });

    // Leave again: now the expanded setting is committed as seen.
    await screen.rerender(
      <NewSettingsVisitProvider pathname="/settings/general">
        <div data-settings-page-scroll className="h-96 overflow-y-auto" />
      </NewSettingsVisitProvider>,
    );

    await vi.waitFor(() => {
      expect(readSeenSettingIds()).toContain("response-streaming");
    });
  });
});
