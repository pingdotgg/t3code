import { describe, expect, it, vi } from "vite-plus/test";

import { createDraftSyncController } from "./pluginDraftSync.ts";

describe("plugin draft sync", () => {
  it("keeps another device's revision private until the user resolves a conflicting draft", async () => {
    const apply = vi.fn();
    const conflictChanged = vi.fn();
    const save = vi.fn(async (revision: number, text: string) => ({
      revision: revision + 1,
      text,
    }));
    const sync = createDraftSyncController("My local edit", { apply, conflictChanged, save });
    sync.receive({ revision: 2, text: "Other device edit" });
    sync.flush();
    expect(conflictChanged).toHaveBeenCalledWith(true);
    expect(save).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    sync.choose("local");
    sync.flush();
    await Promise.resolve();
    expect(save).toHaveBeenCalledWith(2, "My local edit");

    sync.receive({ revision: 4, text: "A newer edit" });
    expect(apply).toHaveBeenCalledWith("A newer edit");
    sync.edit("Local follow-up");
    sync.receive({ revision: 5, text: "Other follow-up" });
    sync.choose("remote");
    expect(apply).toHaveBeenLastCalledWith("Other follow-up");
    sync.close();
  });

  it("preserves local references and does not send draft-local context ids", () => {
    const apply = vi.fn();
    const conflictChanged = vi.fn();
    const save = vi.fn();
    const sync = createDraftSyncController("See [note](t3-context://v1/file/local)", {
      apply,
      conflictChanged,
      save,
    });
    sync.receive({ revision: 0, text: "" });
    sync.flush();
    expect(save).not.toHaveBeenCalled();
    sync.close();
  });
});
