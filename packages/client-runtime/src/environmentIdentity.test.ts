import { ENVIRONMENT_NAME_MAX_LENGTH, EnvironmentName } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { environmentNameToSave, resolveEnvironmentNameEdit } from "./environmentIdentity.ts";

const decodeEnvironmentName = Schema.decodeUnknownOption(EnvironmentName);

describe("environmentNameToSave", () => {
  it("never splits a trailing emoji into a lone surrogate at the 64-unit cap", () => {
    const saved = environmentNameToSave(`${"a".repeat(63)}😀`, "Old Name");
    expect(saved).toBe("a".repeat(63));
    expect(saved?.isWellFormed()).toBe(true);
    expect(decodeEnvironmentName(saved)._tag).toBe("Some");
  });

  it("preserves an emoji that fits within the 64-unit cap", () => {
    const exact = `${"a".repeat(62)}😀`;
    expect(exact.length).toBe(ENVIRONMENT_NAME_MAX_LENGTH);
    expect(environmentNameToSave(`  ${exact}  `, "Old Name")).toBe(exact);
  });

  it("keeps flags, ZWJ sequences, combining marks, and trailing spaces clean", () => {
    expect(environmentNameToSave(`${"a".repeat(62)}🇺🇸`, "Old Name")).toBe("a".repeat(62));
    expect(environmentNameToSave(`${"a".repeat(60)}👨‍👩‍👧‍👦`, "Old Name")).toBe("a".repeat(60));
    expect(environmentNameToSave(`${"a".repeat(63)}e\u0301`, "Old Name")).toBe("a".repeat(63));
    expect(environmentNameToSave(`${"a".repeat(62)} 😀`, "Old Name")).toBe("a".repeat(62));
  });

  it("returns null when nothing changes, including an unedited overlong hostname", () => {
    const overlongHost = `${"a".repeat(63)}😀`;
    expect(environmentNameToSave(overlongHost, overlongHost)).toBeNull();
    expect(environmentNameToSave(`${"a".repeat(63)}😀`, "a".repeat(63))).toBeNull();
    expect(environmentNameToSave("   ", "Old Name")).toBe("");
  });
});

describe("resolveEnvironmentNameEdit", () => {
  it("rejects typing an emoji when only one UTF-16 code unit remains", () => {
    const text = "a".repeat(63);
    expect(resolveEnvironmentNameEdit({ text, proposedText: `${text}😀` })).toBe(text);
  });

  it("accepts an emoji that reaches the 64-unit cap exactly", () => {
    const text = "a".repeat(62);
    expect(resolveEnvironmentNameEdit({ text, proposedText: `${text}😀` })).toBe(`${text}😀`);
  });

  it("truncates an overlong paste without splitting surrogates or grapheme clusters", () => {
    const pasted = resolveEnvironmentNameEdit({ text: "", proposedText: `${"a".repeat(63)}😀` });
    expect(pasted).toBe("a".repeat(63));
    expect(pasted.isWellFormed()).toBe(true);

    expect(resolveEnvironmentNameEdit({ text: "", proposedText: `${"a".repeat(62)}🇺🇸` })).toBe(
      "a".repeat(62),
    );
    expect(
      resolveEnvironmentNameEdit({
        text: `${"a".repeat(61)}👨`,
        proposedText: `${"a".repeat(61)}👨‍👩`,
      }),
    ).toBe(`${"a".repeat(61)}👨`);
  });

  it("keeps edits inside an existing name without deleting trailing characters or selections", () => {
    const full = "a".repeat(64);
    expect(resolveEnvironmentNameEdit({ text: full, proposedText: `x${full}` })).toBe(full);
    // Replacing 1 selected character at the end with a 2-unit emoji rejects instead of deleting it.
    expect(
      resolveEnvironmentNameEdit({
        text: `${"a".repeat(63)}b`,
        proposedText: `${"a".repeat(63)}😀`,
      }),
    ).toBe(`${"a".repeat(63)}b`);
    // Pasting into the middle fits only the prefix of the pasted text that stays within 64 units.
    const base = `${"a".repeat(61)}😀`;
    expect(
      resolveEnvironmentNameEdit({
        text: base,
        proposedText: `${"a".repeat(61)}x😀😀`,
      }),
    ).toBe(`${"a".repeat(61)}x😀`);
    // Replacing a trailing emoji sharing a high surrogate keeps the surrogate pair intact.
    expect(
      resolveEnvironmentNameEdit({
        text: `${"a".repeat(62)}😀`,
        proposedText: `${"a".repeat(62)}😁x`,
      }),
    ).toBe(`${"a".repeat(62)}😁`);
    // Inserting before a flag that shares the leading regional indicator never splits the flag.
    expect(
      resolveEnvironmentNameEdit({
        text: `${"a".repeat(59)}🇺🇸`,
        proposedText: `${"a".repeat(59)}🇺ab🇺🇸`,
        replacement: "🇺ab",
      }),
    ).toBe(`${"a".repeat(59)}🇺🇸`);
    // Even with room for one indicator, truncating must not fuse a lone indicator into a trailing flag.
    expect(
      resolveEnvironmentNameEdit({
        text: `${"a".repeat(57)}🇺🇸`,
        proposedText: `${"a".repeat(57)}x🇺ab🇺🇸`,
        replacement: "x🇺ab",
      }),
    ).toBe(`${"a".repeat(57)}x🇺🇸`);
    // Rejects pasting a flag into a 62-unit field instead of accepting half the flag.
    expect(
      resolveEnvironmentNameEdit({
        text: "a".repeat(62),
        proposedText: `${"a".repeat(62)}🇺🇸`,
      }),
    ).toBe("a".repeat(62));
  });

  it("preserves trailing text when pasting at offset 0 with a matching prefix", () => {
    const pastedAtStart = `a${"x".repeat(64)}`;
    // Nitro passes `replacement`: pasting at offset 0 keeps the original trailing "a".
    expect(
      resolveEnvironmentNameEdit({
        text: "a",
        proposedText: `${pastedAtStart}a`,
        replacement: pastedAtStart,
      }),
    ).toBe(`a${"x".repeat(62)}a`);
    // Nitro pasting at offset 1 with a matching trailing character keeps the original leading "a".
    const pastedAtEnd = `${"x".repeat(64)}a`;
    expect(
      resolveEnvironmentNameEdit({
        text: "a",
        proposedText: `a${pastedAtEnd}`,
        replacement: pastedAtEnd,
      }),
    ).toBe(`a${"x".repeat(63)}`);
    // React Native passes pre-edit `selection`: pasting at offset 0 keeps the original trailing "a".
    expect(
      resolveEnvironmentNameEdit({
        text: "a",
        proposedText: `${pastedAtStart}a`,
        selection: { start: 0, end: 0 },
      }),
    ).toBe(`a${"x".repeat(62)}a`);
    // Without `replacement` or `selection` (e.g. composition end), still keeps the trailing text.
    expect(
      resolveEnvironmentNameEdit({
        text: "a",
        proposedText: `${pastedAtStart}a`,
      }),
    ).toBe(`a${"x".repeat(62)}a`);
    expect(
      resolveEnvironmentNameEdit({
        text: "ab",
        proposedText: `a${"x".repeat(64)}ab`,
      }),
    ).toBe(`a${"x".repeat(61)}ab`);
  });

  it("uses selection to disambiguate repeated text when replacement matches multiple offsets", () => {
    const text = `${"ab".repeat(31)}a`;
    const proposedText = `${"ab".repeat(32)}a`;
    expect(
      resolveEnvironmentNameEdit({
        text,
        proposedText,
        replacement: "ab",
        selection: { start: 62, end: 62 },
      }),
    ).toBe(`${text.slice(0, 62)}aa`);
    expect(
      resolveEnvironmentNameEdit({
        text,
        proposedText,
        replacement: "ab",
        selection: { start: 0, end: 0 },
      }),
    ).toBe(`a${text}`);
    // Autocorrect replacing a word ending at the caret uses the closest replacement range.
    expect(
      resolveEnvironmentNameEdit({
        text,
        proposedText,
        replacement: "abab",
        selection: { start: 62, end: 62 },
      }),
    ).toBe(`${text.slice(0, 62)}aa`);
  });

  it("still allows deleting characters from an already-overlong initial hostname", () => {
    const overlong = "a".repeat(70);
    expect(resolveEnvironmentNameEdit({ text: overlong, proposedText: "a".repeat(69) })).toBe(
      "a".repeat(69),
    );
    expect(resolveEnvironmentNameEdit({ text: overlong, proposedText: `${overlong}x` })).toBe(
      overlong,
    );
  });
});
