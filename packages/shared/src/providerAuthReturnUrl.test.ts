import { describe, expect, it } from "vite-plus/test";
import {
  buildProviderAuthReturnUrl,
  desktopProviderAuthReturnUrl,
  providerAuthReturnUrl,
} from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["t3code", "t3code-dev"])(
    "returns to %s Welcome and the selected settings instance from path and hash forms",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(providerAuthReturnUrl(`${scheme}://app/#/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
      expect(
        providerAuthReturnUrl(
          `${scheme}://app/?code=outer#/settings/providers?environmentId=remote-1&instanceId=work&code=inner`,
        ),
      ).toBe(`${scheme}://app/settings/providers?environmentId=remote-1&instanceId=work`);
    },
  );

  it.each([
    "t3code://attacker/welcome",
    "t3code://app/welcome/../evil",
    "t3code://app/#/welcome/../evil",
    "t3code://app/#//attacker/welcome",
    "t3code://app/CLERK-ROUTER/VIRTUAL/sign-up#/settings/providers",
    "https://app.t3.codes/#/settings/providers",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());

  it.each([
    [
      "t3code://app/#/settings/providers?environmentId=remote-1",
      "t3code://app/settings/providers?environmentId=remote-1&instanceId=work",
    ],
    ["t3code://app/#/welcome?setup=codex", "t3code://app/welcome#agents:remote-1"],
    ["http://127.0.0.1:5173/welcome", "http://127.0.0.1:5173/welcome#agents:remote-1"],
    ["t3code://app/#/", undefined],
  ])("builds the return URL for %s", (href, expected) =>
    expect(
      buildProviderAuthReturnUrl(href, { environmentId: "remote-1", instanceId: "work" }),
    ).toBe(expected),
  );

  it.each([
    [
      "t3code://app/settings/providers?instanceId=work&code=secret",
      "t3code://app/#/settings/providers?instanceId=work",
    ],
    ["t3code://app/welcome#agents:machine-id", "t3code://app/#/welcome#agents:machine-id"],
    ["t3code-dev://app/welcome", undefined],
    ["https://app.t3.codes/welcome", undefined],
  ])("translates %s for the desktop app's hash routes", (url, expected) =>
    expect(desktopProviderAuthReturnUrl(url, false)).toBe(expected),
  );
});
