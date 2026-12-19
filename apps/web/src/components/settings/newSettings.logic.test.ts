import { beforeEach, describe, expect, it } from "vite-plus/test";

import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import {
  computeUnseenSettings,
  ensureSeenSettingsBaseline,
  markSettingsSeen,
  readSeenSettingIds,
  SEEN_SETTING_IDS_STORAGE_KEY,
} from "./newSettings.logic";
import type { SettingsPath, SettingsSearchItem } from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  { id: "word-wrap", title: "Word wrap", to: "/settings/general" },
  { id: "response-streaming", title: "Response streaming", to: "/settings/chat" },
  {
    id: "worktree-alias",
    targetId: "storage-worktrees",
    title: "Keep worktrees",
    to: "/settings/worktrees",
  },
  { id: "storage-worktrees", title: "Worktree cleanup", to: "/settings/worktrees" },
  { id: "diag-export", title: "Export diagnostics", to: "/settings/diagnostics" },
  {
    id: "keybinding-open-settings",
    title: "Open settings",
    to: "/settings/keybindings",
    secondary: true,
  },
  { id: "secret-providers", title: "Secret providers", to: "/settings/secrets" },
];

describe("newSettings.logic", () => {
  beforeEach(() => {
    removeLocalStorageItem(SEEN_SETTING_IDS_STORAGE_KEY);
  });

  it("silently baselines existing settings on first launch and reports no unseen dots before baseline", () => {
    expect(readSeenSettingIds()).toBeNull();
    expect(computeUnseenSettings({ seenIds: null, availableItems: ITEMS })).toMatchObject({
      hasAny: false,
    });

    const baseline = ensureSeenSettingsBaseline(["word-wrap", "response-streaming"]);
    expect(baseline).toEqual(["word-wrap", "response-streaming"]);
    expect(readSeenSettingIds()).toEqual(["word-wrap", "response-streaming"]);

    // Subsequent launches keep the existing baseline so newly shipped settings are detected.
    expect(ensureSeenSettingsBaseline(["word-wrap", "response-streaming", "brand-new"])).toEqual([
      "word-wrap",
      "response-streaming",
    ]);
  });

  it("detects newly added settings, maps detail pages to parent sections, ignores secondary items, and respects visibleNavPaths", () => {
    const result = computeUnseenSettings({
      seenIds: ["word-wrap", "storage-worktrees"],
      availableItems: ITEMS,
      visibleNavPaths: new Set<SettingsPath>([
        "/settings/general",
        "/settings/chat",
        "/settings/worktrees",
        "/settings/maintenance",
        "/settings/keybindings",
      ]),
    });

    expect(result.hasAny).toBe(true);
    // "worktree-alias" targets already-seen "storage-worktrees", "keybinding-*" is secondary,
    // and "/settings/secrets" is omitted from visibleNavPaths.
    expect([...result.unseenIds]).toEqual(["response-streaming", "diag-export"]);
    expect([...result.unseenSections]).toEqual(["/settings/chat", "/settings/maintenance"]);
  });

  it("persists newly seen settings incrementally without redundant writes", () => {
    ensureSeenSettingsBaseline(["word-wrap"]);

    expect(markSettingsSeen(["word-wrap"])).toBe(false);
    expect(markSettingsSeen(["response-streaming", "response-streaming"])).toBe(true);
    expect(readSeenSettingIds()).toEqual(["word-wrap", "response-streaming"]);
    expect(markSettingsSeen(["response-streaming"])).toBe(false);
  });
});
