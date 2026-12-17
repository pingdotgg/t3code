import { describe, expect, it } from "vite-plus/test";

import { buildContextMenuTemplate } from "./ElectronMenu.ts";

describe("buildContextMenuTemplate", () => {
  it("inserts an automatic separator before a destructive item after an earlier explicit separator section", () => {
    const template = buildContextMenuTemplate(
      [
        { id: "open", label: "Open" },
        { id: "rename", label: "Rename", separatorBefore: true },
        { id: "duplicate", label: "Duplicate" },
        { id: "delete", label: "Delete", destructive: true },
        { id: "purge", label: "Purge", destructive: true },
      ],
      () => {},
    );

    expect(template.map((entry) => (entry.type === "separator" ? "---" : entry.label))).toEqual([
      "Open",
      "---",
      "Rename",
      "Duplicate",
      "---",
      "Delete",
      "Purge",
    ]);
  });

  it("does not duplicate a separator when a destructive section starts with an explicit separator", () => {
    const template = buildContextMenuTemplate(
      [
        { id: "open", label: "Open" },
        { id: "delete", label: "Delete", separatorBefore: true, destructive: true },
        { id: "purge", label: "Purge", destructive: true },
      ],
      () => {},
    );

    expect(template.map((entry) => (entry.type === "separator" ? "---" : entry.label))).toEqual([
      "Open",
      "---",
      "Delete",
      "Purge",
    ]);
  });
});
