import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SecretRequestAnswerInput, secretRequestPageUrl } from "./secretRequest.ts";

const decodeAnswerInput = Schema.decodeUnknownSync(SecretRequestAnswerInput);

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
  it.each([
    { type: "save", secret: " " },
    { type: "save", secret: "  pw  " },
    { type: "save", values: { password: " " } },
    { type: "save", values: { password: "  pw  " } },
  ])("keeps the spaces of a saved secret on the wire: %j", (answer) => {
    const input = { threadId: "thread", turnItemId: "item", answer };
    expect(decodeAnswerInput(input)).toEqual(input);
  });
});
