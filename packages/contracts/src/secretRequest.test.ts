import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SecretRequestAnswerInput, secretRequestPageUrl } from "./secretRequest.ts";

describe("secretRequestPageUrl", () => {
  it("opens only http and https pages", () => {
    expect(secretRequestPageUrl("https://accounts.google.com/o/oauth2/auth?x=1")?.host).toBe(
      "accounts.google.com",
    );
    expect(secretRequestPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretRequestPageUrl("https://?state=x")).toBeNull();
    expect(secretRequestPageUrl("not a url")).toBeNull();
  });
});

describe("SecretRequestAnswerInput", () => {
  const decode = Schema.decodeUnknownSync(SecretRequestAnswerInput);
  const ids = { threadId: "thread", turnItemId: "item" };

  it.each([
    { type: "save", secret: " " },
    { type: "save", secret: "  pw  " },
    { type: "save", values: { password: " " } },
    { type: "save", values: { password: "  pw  " } },
  ])("keeps a saved secret's spaces: %j", (answer) => {
    expect(decode({ ...ids, answer })).toEqual({ ...ids, answer });
  });

  it("refuses an empty secret", () => {
    expect(() => decode({ ...ids, answer: { type: "save", secret: "" } })).toThrow();
  });
});
