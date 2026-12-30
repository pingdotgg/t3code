import { describe, expect, it } from "vite-plus/test";

import { environmentNameToSave, resolveEnvironmentNameEdit } from "./environmentIdentity.ts";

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
    ["keeps a selection its replacement is too long for", `${a(63)}b`, `${a(63)}😀`, `${a(63)}b`],
    ["shortens a name already past the limit", a(70), a(69), a(69)],
  ])("%s", (_name, text, proposedText, expected) => {
    expect(resolveEnvironmentNameEdit({ text, proposedText })).toBe(expected);
  });
});
