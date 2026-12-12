import { describe, expect, it } from "vite-plus/test";

import type { Theme } from "../../ui/theme.ts";
import { composerChips, type ComposerChipInputs } from "./composerChips.ts";

const source = "model:codex/gpt-5.4";

describe("composerChips", () => {
  it("keeps a shown model chip when backspace removes its trailing space", () => {
    const base = {
      records: [],
      skillLabels: new Map(),
      modelLabels: new Map([[source, "GPT-5.4"]]),
      // Model chips have no accent, so they read only the foreground.
      theme: { foreground: "#000000" } as Theme,
      previous: [],
    } satisfies Omit<ComposerChipInputs, "text" | "previousModels">;
    const typed = `ask ${source}`;

    const unconfirmed = composerChips({ ...base, text: typed, previousModels: [] });
    expect(unconfirmed.models).toEqual([]);

    const shown = composerChips({ ...base, text: `${typed} `, previousModels: [] });
    const backspaced = composerChips({ ...base, text: typed, previousModels: shown.models });
    expect(backspaced.chips.map((chip) => chip.source)).toEqual([source]);
  });
});
