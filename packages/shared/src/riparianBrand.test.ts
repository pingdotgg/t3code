import { describe, expect, it } from "vite-plus/test";

import { rebrandCustomerText, rebrandTranslationCatalog } from "./riparianBrand.ts";

describe("riparianBrand", () => {
  it("rebrands customer-facing T3 product names to RA while preserving CLI/env identifiers", () => {
    expect(rebrandCustomerText("Start T3 Code on your computer.")).toBe(
      "Start RA Code on your computer.",
    );
    expect(rebrandCustomerText("Sign in to T3 Connect via T3 Account.")).toBe(
      "Sign in to RA Connect via RA Account.",
    );
    expect(rebrandCustomerText("Der T3-Connect-Tunnel wurde entfernt.")).toBe(
      "Der RA-Connect-Tunnel wurde entfernt.",
    );
    expect(rebrandCustomerText("T3 Tools’ liability is limited.")).toBe(
      "RiparianAi’ liability is limited.",
    );
    expect(rebrandCustomerText("Run `t3 connect` with T3CODE_RELAY_URL set.")).toBe(
      "Run `t3 connect` with T3CODE_RELAY_URL set.",
    );
  });

  it("rebrands nested translation catalog entries without mutating unrelated branches", () => {
    const untouched = ["Hello", ["name"]];
    const catalog = {
      a: "Update T3 Code to continue.",
      b: ["Connected through ", ["product"], " in T3 Code"],
      c: untouched,
    };
    const result = rebrandTranslationCatalog(catalog);
    expect(result.a).toBe("Update RA Code to continue.");
    expect(result.b).toEqual(["Connected through ", ["product"], " in RA Code"]);
    expect(result.c).toBe(untouched);
  });
});
