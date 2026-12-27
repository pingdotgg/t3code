import { afterEach, describe, expect, it } from "vite-plus/test";
import { configureHostedAppUrl } from "./connectAuth.ts";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

afterEach(() => configureHostedAppUrl(undefined));

describe("provider auth return destinations", () => {
  it("returns to this install's own web app and to no other origin", () => {
    configureHostedAppUrl("https://cloud.example.com:8443");
    expect(providerAuthReturnUrl("https://cloud.example.com:8443/settings/providers")).toBe(
      "https://cloud.example.com:8443/settings/providers",
    );
    expect(providerAuthReturnUrl("https://cloud.example.com/welcome")).toBeUndefined();
    expect(
      providerAuthReturnUrl("https://cloud.example.com.evil.example:8443/welcome"),
    ).toBeUndefined();
  });
  it.each(["cabricode"])("returns to %s Welcome and the selected settings instance", (scheme) => {
    expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
      `${scheme}://app/welcome#agents:machine-id`,
    );
    expect(
      providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
    ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
  });
  it.each([
    "cabricode://attacker/welcome",
    "cabricode://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
