import { describe, expect, it } from "vite-plus/test";
import { parseCliProxyAddresses } from "./cliProxySettings.logic";

describe("parseCliProxyAddresses", () => {
  it("normalizes and preserves the order of comma-separated origins", () => {
    expect(
      parseCliProxyAddresses(" , HTTP://192.168.0.101:8317/v1, https://nas.example.ts.net:8443/, "),
    ).toEqual({
      kind: "valid",
      addresses: ["http://192.168.0.101:8317", "https://nas.example.ts.net:8443"],
    });
    expect(parseCliProxyAddresses(" ,  , ")).toEqual({ kind: "valid", addresses: [] });
  });

  it.each([
    "localhost:8317",
    "ftp://localhost:8317",
    "https://good.test, http://",
    "https://example.test/x",
    "https://user:pass@example.test",
    "https://example.test?key=x",
  ])("rejects %s", (input) => {
    expect(parseCliProxyAddresses(input)).toEqual({ kind: "invalid-address" });
  });

  it("does not accept more than four entries", () => {
    expect(
      parseCliProxyAddresses("https://a.test, https://b.test, https://c.test, , https://d.test")
        .kind,
    ).toBe("valid");
    expect(
      parseCliProxyAddresses(
        "https://a.test, https://b.test, https://c.test, https://d.test, https://e.test",
      ),
    ).toEqual({ kind: "too-many" });
  });
});
