import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { parseProviderHeaders } from "./AgentsAcpSessions.ts";

describe("parseProviderHeaders", () => {
  it("sends no headers for a blank field", () => {
    assert.deepStrictEqual(parseProviderHeaders(mSource, "  "), {
      ok: true,
      headers: undefined,
    });
  });

  it("refuses values that aren't strings", () => {
    assert.deepStrictEqual(parseProviderHeaders(mSource, '{"X-Retries":3}'), {
      ok: false,
      error: "Headers must be a JSON object with string values.",
    });
  });

  it("keeps a JSON object of strings", () => {
    assert.deepStrictEqual(parseProviderHeaders(mSource, '{"Authorization":"Bearer x"}'), {
      ok: true,
      headers: { Authorization: "Bearer x" },
    });
  });
});
