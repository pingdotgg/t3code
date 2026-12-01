import { PluginId, type PluginInstallation } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { matchPluginShortcut } from "./pluginShortcuts";

function plugin(id: string, shortcut: string, enabled = true): PluginInstallation {
  return {
    enabled,
    source: "local",
    manifest: {
      apiVersion: 1,
      id: PluginId.make(id),
      name: id,
      version: "1.0.0",
      contributes: {
        commands: [{ id: "draft", name: "Draft", prompt: "Draft text", shortcut }],
      },
    },
  };
}

const key = {
  key: "j",
  code: "KeyJ",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
};

describe("plugin shortcuts", () => {
  it("matches an enabled command with the usual platform modifier", () => {
    expect(matchPluginShortcut([plugin("drafts", "mod+shift+j")], key, "MacIntel")?.prompt).toBe(
      "Draft text",
    );
    expect(matchPluginShortcut([plugin("drafts", "mod+shift+j")], key, "Win32")).toBeUndefined();
  });

  it("ignores disabled commands and ambiguous chords", () => {
    const first = plugin("first", "mod+shift+j");
    expect(
      matchPluginShortcut([plugin("off", "mod+shift+j", false)], key, "MacIntel"),
    ).toBeUndefined();
    expect(
      matchPluginShortcut([first, plugin("second", "cmd+shift+j")], key, "MacIntel"),
    ).toBeUndefined();
  });

  it("leaves typing and submission keys alone", () => {
    expect(
      matchPluginShortcut([plugin("type", "shift+j")], { ...key, metaKey: false }, "MacIntel"),
    ).toBeUndefined();
    expect(
      matchPluginShortcut([plugin("send", "mod+enter")], { ...key, key: "Enter" }, "MacIntel"),
    ).toBeUndefined();
  });
});
