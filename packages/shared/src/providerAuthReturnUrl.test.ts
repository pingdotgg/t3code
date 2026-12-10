import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["t3code"])("returns to %s Welcome and the selected settings instance", (scheme) => {
    expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
      `${scheme}://app/welcome#agents:machine-id`,
    );
    expect(
      providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
    ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
  });
  it.each([
    "t3code://attacker/welcome",
    "t3code://app/welcome/../evil",
    "https://attacker.example/welcome",
    "https://other-user.tail1234.ts.net/welcome",
    "http://192.168.1.50:3773/welcome",
    "http://10.0.0.5:3773/settings/providers",
    "http://100.64.0.10:3773/welcome",
    "http://attacker.local/welcome",
    "http://attacker/welcome",
  ])("rejects %s by default", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());

  it("allows non-loopback origins only when explicitly listed in trustedOrigins", () => {
    expect(
      providerAuthReturnUrl("https://my-box.tail1234.ts.net/settings/providers?instanceId=work", {
        trustedOrigins: ["https://my-box.tail1234.ts.net"],
      }),
    ).toBe("https://my-box.tail1234.ts.net/settings/providers?instanceId=work");
    expect(
      providerAuthReturnUrl("http://my-box.tail1234.ts.net/welcome", {
        trustedOrigins: ["https://my-box.tail1234.ts.net"],
      }),
    ).toBeUndefined();
    expect(
      providerAuthReturnUrl("https://other.tail1234.ts.net/welcome", {
        trustedOrigins: ["https://my-box.tail1234.ts.net"],
      }),
    ).toBeUndefined();
  });
});
