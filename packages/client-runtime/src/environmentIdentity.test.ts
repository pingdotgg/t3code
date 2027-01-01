import { describe, expect, it } from "vite-plus/test";

import {
  environmentNameToSave,
  resolveEnvironmentNameEdit,
  trackNameSelection,
} from "./environmentIdentity.ts";

const a = (length: number) => "a".repeat(length);

describe("environmentNameToSave", () => {
  it("cuts an overlong name before the emoji that does not fit", () => {
    expect(environmentNameToSave(`${a(62)}😀`, "Old name")).toBe(`${a(62)}😀`);
    expect(environmentNameToSave(`${a(63)}😀`, "Old name")).toBe(a(63));
    expect(environmentNameToSave(`${a(62)}🇺🇸`, "Old name")).toBe(a(62));
  });
});

describe("resolveEnvironmentNameEdit", () => {
  it.each([
    ["accepts an emoji that just fits", a(62), `${a(62)}😀`, `${a(62)}😀`],
    ["rejects an emoji with one unit left", a(63), `${a(63)}😀`, a(63)],
    ["cuts a paste before a flag", "", `${a(62)}🇺🇸`, a(62)],
    ["keeps the text after a paste", "Mac 😀", `Mac ${a(70)}😀`, `Mac ${a(58)}😀`],
    ["keeps a full name", `${a(62)}😀`, `x${a(62)}😀`, `${a(62)}😀`],
    ["keeps emoji that share a surrogate whole", `${a(60)}😀`, `${a(60)}😁😁😀`, `${a(60)}😁😀`],
    ["replaces a selection when nothing fits", `${a(63)}b`, `${a(63)}😀`, a(63)],
    ["replaces a selection with the part that fits", `${a(62)}bc`, `${a(62)}b😀`, `${a(62)}b`],
    ["does not count spaces around the name", "Old", ` ${a(62)}😀 `, ` ${a(62)}😀 `],
    ["cuts a paste after its leading space", "Old", ` ${a(62)}😀b`, ` ${a(62)}😀`],
    ["counts a letter that replaces a leading space", ` ${a(64)}`, `b${a(64)}`, a(64)],
    ["leaves a name already past the limit", a(70), `${a(70)}b`, a(70)],
    ["shortens a name already past the limit", a(70), a(69), a(69)],
  ])("%s", (_name, text, proposedText, expected) => {
    expect(resolveEnvironmentNameEdit({ text, proposedText })).toBe(expected);
  });

  it("keeps a shared emoji base only when it was outside the selection", () => {
    const prefix = a(61);
    const edit = { text: `${prefix}👍X`, proposedText: `${prefix}👍🏽` };
    expect(resolveEnvironmentNameEdit({ ...edit, replacement: "👍🏽" })).toBe(prefix);
    expect(resolveEnvironmentNameEdit({ ...edit, replacement: "🏽" })).toBe(`${prefix}👍`);
    const replaceFrom = (start: number) =>
      resolveEnvironmentNameEdit({ ...edit, afterCaret: 0, selectionBefore: { start, end: 64 } });
    expect(replaceFrom(61)).toBe(prefix);
    expect(replaceFrom(63)).toBe(`${prefix}👍`);
    // A keyboard can report the collapsed caret before replacing text behind it.
    expect(replaceFrom(64)).toBe(prefix);
    expect(resolveEnvironmentNameEdit(edit)).toBe(prefix);
    expect(resolveEnvironmentNameEdit({ ...edit, text: `${prefix}👍` })).toBe(`${prefix}👍`);
  });

  it.each([
    ["replacing X", 63, `${a(61)}👍X`, `${a(61)}👍🏽`, `${a(61)}👍`],
    ["replacing 👍X", 61, `${a(61)}👍X`, `${a(61)}👍🏽`, a(61)],
    ["inserting after 👍", 62, `${a(62)}👍`, `${a(62)}👍🏽`, `${a(62)}👍`],
  ] as const)(
    "handles Android collapsing a selection before %s",
    (_, start, text, proposedText, expected) => {
      const range = trackNameSelection(null, { start, end: 64 });
      const selectionBefore = trackNameSelection(range, { start: 64, end: 64 });
      expect(
        resolveEnvironmentNameEdit({ text, proposedText, selectionBefore, afterCaret: 0 }),
      ).toBe(expected);
    },
  );

  it.each([
    ["ก้", "้"],
    ["नि", "ि"],
    ["👍🏽", "🏽"],
  ])("keeps %s when its last mark is entered again", (ending, replacement) => {
    const text = a(64 - ending.length) + ending;
    expect(
      resolveEnvironmentNameEdit({ text, proposedText: text + replacement, replacement }),
    ).toBe(text);
  });

  it("matches a repeated paste only at whole emoji boundaries", () => {
    const prefix = `${a(58)}👍🏽`;
    const replacement = "👍🏽👍";
    expect(
      resolveEnvironmentNameEdit({
        text: prefix + "👍",
        proposedText: prefix + replacement,
        replacement,
      }),
    ).toBe(prefix);
  });

  it("keeps the name around a paste that repeats part of it", () => {
    const x = (length: number) => "x".repeat(length);
    const before = { text: "prod", proposedText: `prod-${x(60)}prod` };
    const kept = `prod-${x(55)}prod`;
    expect(resolveEnvironmentNameEdit(before)).toBe(kept);
    expect(resolveEnvironmentNameEdit({ ...before, afterCaret: 4 })).toBe(kept);
    expect(resolveEnvironmentNameEdit({ ...before, replacement: `prod-${x(60)}` })).toBe(kept);
    // The same text, pasted after the name instead.
    const cut = `prod-${x(59)}`;
    expect(resolveEnvironmentNameEdit({ ...before, afterCaret: 0 })).toBe(cut);
    expect(resolveEnvironmentNameEdit({ ...before, replacement: `-${x(60)}prod` })).toBe(cut);
  });
});
