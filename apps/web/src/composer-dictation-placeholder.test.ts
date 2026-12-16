import { describe, expect, it } from "vite-plus/test";

import {
  collectDictationPlaceholders,
  dictationPlaceholderCardLabel,
  dictationPlaceholderPreview,
} from "./composer-dictation-placeholder";

describe("dictation placeholders", () => {
  it("collects waiting and live placeholders with their exact source", () => {
    const text = "before <🔴=A/> between <🔴=Bc_1>Hello world</🔴> after";
    expect(collectDictationPlaceholders(text)).toEqual([
      {
        start: 7,
        end: 14,
        source: "<🔴=A/>",
        id: "A",
        text: "",
        live: false,
      },
      {
        start: 23,
        end: 48,
        source: "<🔴=Bc_1>Hello world</🔴>",
        id: "Bc_1",
        text: "Hello world",
        live: true,
      },
    ]);
  });

  it("ignores incomplete and unrelated markup", () => {
    expect(collectDictationPlaceholders("a <🔴=B b <🔴=C/ <🔴>plain</🔴> c")).toEqual([]);
  });

  it("previews at most the first 20 transcription characters", () => {
    expect(dictationPlaceholderPreview("short")).toBe("short");
    expect(dictationPlaceholderPreview("one two three four f")).toBe("one two three four f");
    expect(dictationPlaceholderPreview("one two three four fi")).toBe("one two three four f…");
    expect(dictationPlaceholderPreview("😀".repeat(21))).toBe(`${"😀".repeat(20)}…`);
  });

  it("labels waiting and live cards", () => {
    expect(dictationPlaceholderCardLabel({ live: false, text: "", id: "A" })).toBe("🔴 …");
    expect(dictationPlaceholderCardLabel({ live: true, text: "", id: "A" })).toBe("🔴 …");
    expect(
      dictationPlaceholderCardLabel({
        live: true,
        text: "Hello world, this is a long transcript",
        id: "A",
      }),
    ).toBe("🔴 Hello world, this is…");
  });
});
