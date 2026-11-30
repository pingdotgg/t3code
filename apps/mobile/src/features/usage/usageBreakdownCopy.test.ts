import { formatTokens } from "@t3tools/shared/usageFormat";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import catalog from "../../i18n/translations/en.json";

function costRowMessage(prefix: string): string {
  const matches = Object.values(catalog).filter(
    (text): text is string => typeof text === "string" && text.includes(`${prefix}{tokens} `),
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

describe("Usage cost breakdown token counts", () => {
  it.each([
    [1, "1 token"],
    [2, "2 tokens"],
  ])("pluralizes %i token(s)", (count, tokens) => {
    const values = { share: "100%", n: count, tokens: formatTokens(count) };
    expect(m(costRowMessage("of cost · "), values)).toBe(`100% of cost · ${tokens}`);
    expect(m(costRowMessage("no known rates · "), values)).toBe(`no known rates · ${tokens}`);
  });
});
