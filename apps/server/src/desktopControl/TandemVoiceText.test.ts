import { describe, expect, it } from "vite-plus/test";

import { tandemSpeechText } from "./TandemVoiceText.ts";

describe("tandemSpeechText", () => {
  it("drops Markdown marks and addresses nobody wants read aloud", () => {
    expect(
      tandemSpeechText(
        "**Done.** See [the PR](https://github.com/o/r/pull/9) or https://www.example.com/a/b?c=1 for `snake_case` details.",
      ),
    ).toBe("Done.\nSee the PR or example.com for snake_case details.");
    expect(tandemSpeechText("Run this:\n```sh\nrm -rf x\n```\n- first\n2. second")).toBe(
      "Run this:\nfirst\nsecond",
    );
  });

  it("keeps a lone times sign and marks inside words", () => {
    expect(tandemSpeechText("3 * 4 is 12, and my_var stays.")).toBe(
      "3 * 4 is 12, and my_var stays.",
    );
  });

  it("puts each sentence on its own line so the first one is spoken at once", () => {
    expect(tandemSpeechText("First one. Second one? Third!")).toBe(
      "First one.\nSecond one?\nThird!",
    );
  });

  it("cuts a long sentence at its last clause break before 160 characters", () => {
    const head = `I checked the ${"very ".repeat(20)}long build log,`;
    const tail = " and the only failure is the flaky upload test that retries on its own.";
    const pieces = tandemSpeechText(head + tail).split("\n");
    expect(pieces).toEqual([head, tail.trim()]);
    expect(pieces.every((piece) => piece.length <= 160)).toBe(true);
  });

  it("leaves a long sentence with no clause break whole", () => {
    const long = "word ".repeat(50).trim();
    expect(tandemSpeechText(long)).toBe(long);
  });

  it("is empty for text with nothing to say", () => {
    expect(tandemSpeechText("  ```\ncode\n```  ")).toBe("");
  });
});
