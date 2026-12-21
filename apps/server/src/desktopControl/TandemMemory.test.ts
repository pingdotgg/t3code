import { TANDEM_MEMORY_DEFAULT } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { memoryForPrompt, rememberIn, TANDEM_MEMORY_MAX_BYTES } from "./TandemMemory.ts";

const written = (result: ReturnType<typeof rememberIn>) => {
  if (typeof result === "string") throw new Error(result);
  return result.text;
};

describe("rememberIn", () => {
  it("files a fact under its heading and replaces it by key", () => {
    const first = written(
      rememberIn(TANDEM_MEMORY_DEFAULT, {
        key: "browser",
        about: "this-mac",
        fact: 'The browser is "Brave Browser", opened with open "Brave Browser".',
      }),
    );
    expect(first).toContain('## This Mac\n- browser: The browser is "Brave Browser"');
    const fixed = written(
      rememberIn(first, {
        key: "browser",
        about: "this-mac",
        fact: 'The browser is "Brave Browser Beta"; "Brave Browser" opens stable Brave.',
      }),
    );
    expect(fixed.match(/- browser:/g)).toHaveLength(1);
    expect(fixed).toContain('- browser: The browser is "Brave Browser Beta"');
    expect(written(rememberIn(fixed, { key: "browser" }))).not.toContain("- browser:");
  });

  it("keeps a fact on one line and refuses credentials and contact details", () => {
    const text = written(rememberIn("", { key: "x", fact: "one\n## Not a heading" }));
    expect(text.split("\n").filter((line) => line.startsWith("#"))).toEqual(["## Techniques"]);
    for (const fact of [
      "Log in with password: hunter2hunter2",
      "Ask jo@example.com for access",
      "Call +1 (555) 010-0199 for help",
    ]) {
      expect(rememberIn("", { key: "x", fact })).toBeTypeOf("string");
    }
  });

  it("refuses to grow past the cap but still lets entries shrink", () => {
    const full = `## Techniques\n${"- filler: " + "x".repeat(TANDEM_MEMORY_MAX_BYTES)}`;
    expect(rememberIn(full, { key: "new", fact: "More." })).toContain("full");
    expect(written(rememberIn(full, { key: "filler", fact: "Short." }))).toContain(
      "- filler: Short.",
    );
  });
});

describe("memoryForPrompt", () => {
  it("fits the cap and drops whole lines", () => {
    const long = Array.from({ length: 200 }, (_, i) => `- k${i}: ${"y".repeat(40)}`).join("\n");
    const prompt = memoryForPrompt(long)!;
    expect(new TextEncoder().encode(prompt).length).toBeLessThanOrEqual(TANDEM_MEMORY_MAX_BYTES);
    expect(prompt.endsWith("y")).toBe(true);
    expect(memoryForPrompt("  \n ")).toBeUndefined();
  });
});
