import { describe, expect, it } from "vite-plus/test";

import { jarvisTellPrompt, parseJarvisTell } from "./jarvisTell";

describe("jarvisTellPrompt", () => {
  it("writes the about-line and a line for the owner", () => {
    expect(jarvisTellPrompt({ title: "Retry pipeline 4567", source: "group/app" })).toBe(
      'About "Retry pipeline 4567" (group/app):\n',
    );
  });

  it("puts the request on the second line", () => {
    expect(
      jarvisTellPrompt(
        { title: "Bundle", source: "mobile" },
        'Answer "Wait for next start" instead.',
      ),
    ).toBe('About "Bundle" (mobile):\nAnswer "Wait for next start" instead.');
  });
});

describe("jarvisTellPrompt with a draft", () => {
  const card = { title: "Bundle", source: "mobile" };

  it("keeps an empty draft out of the prompt", () => {
    expect(jarvisTellPrompt(card, "Q", "")).toBe('About "Bundle" (mobile):\nQ');
  });

  it("puts the about-line first and the draft after a blank line", () => {
    expect(jarvisTellPrompt(card, undefined, "my draft")).toBe(
      'About "Bundle" (mobile):\n\nmy draft',
    );
  });

  it("puts the request between the about-line and the draft", () => {
    expect(jarvisTellPrompt(card, "Q", "my\ndraft")).toBe(
      'About "Bundle" (mobile):\nQ\n\nmy\ndraft',
    );
  });

  it("leaves the draft as the banner's rest once the about-line is dismissed", () => {
    expect(parseJarvisTell(jarvisTellPrompt(card, undefined, "my draft"))).toEqual({
      ...card,
      rest: "\nmy draft",
    });
  });
});

describe("parseJarvisTell", () => {
  it.each([
    ["plain", { title: "Reply to Dana", source: "group/project!46852" }],
    ["quotes", { title: 'Answer "yes" to "Dana"', source: 'repo "main"' }],
    ["parentheses", { title: "Retry (again) the job", source: "group/app (fork)" }],
    ["colons", { title: "Fix: the build: now", source: "host:8080/group/app" }],
    ["everything at once", { title: 'Say "ok" (x): " (y)', source: "a: (b)" }],
    ["empty fields", { title: "", source: "" }],
  ])("round-trips a card with %s", (_label, card) => {
    expect(parseJarvisTell(jarvisTellPrompt(card, "keep the rest\nand this"))).toEqual({
      ...card,
      rest: "keep the rest\nand this",
    });
  });

  it("gives an empty rest when nothing follows the about-line", () => {
    expect(parseJarvisTell('About "T" (S):\n')).toEqual({ title: "T", source: "S", rest: "" });
  });

  it.each([
    ["a different first line", 'Regarding "T" (S):\nhello'],
    ["no newline after the about-line", 'About "T" (S):'],
    ["text before the about-line", 'hi About "T" (S):\nhello'],
    ["a missing colon", 'About "T" (S)\nhello'],
    ["a missing source", 'About "T":\nhello'],
    ["an empty prompt", ""],
    ["the about-line on the second line", 'hello\nAbout "T" (S):\n'],
  ])("returns null for %s", (_label, prompt) => {
    expect(parseJarvisTell(prompt)).toBeNull();
  });
});
