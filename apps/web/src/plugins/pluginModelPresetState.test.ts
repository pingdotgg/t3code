import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  readPresetDocument,
  savePreset,
  undoPreset,
  writePresetDocument,
} from "./pluginModelPresetState";

const first = { instanceId: ProviderInstanceId.make("codex"), model: "first" };
const second = { instanceId: ProviderInstanceId.make("codex"), model: "second" };

describe("plugin model presets", () => {
  it("round-trips preset changes and undoes only if the saved version still matches", () => {
    const empty = readPresetDocument("");
    const created = savePreset(empty, "Review", first, 10);
    const edited = savePreset(created, "Review", second, 11);
    const reloaded = readPresetDocument(writePresetDocument(edited));
    expect(undoPreset(reloaded, 1, 12)).toBe(reloaded);

    const unedited = undoPreset(reloaded, 2, 12);
    expect(unedited.presets).toEqual([{ name: "Review", selection: first }]);
    expect(undoPreset(unedited, 1, 13).presets).toEqual([]);
  });

  it("restores a deleted preset and rejects expired changes", () => {
    const created = savePreset(readPresetDocument(""), "Review", first, 10);
    const deleted = savePreset(created, "Review", null, 11);
    expect(undoPreset(deleted, 2, 12).presets).toEqual(created.presets);
    expect(undoPreset(deleted, 2, 31 * 24 * 60 * 60 * 1000)).toBe(deleted);
  });
});
