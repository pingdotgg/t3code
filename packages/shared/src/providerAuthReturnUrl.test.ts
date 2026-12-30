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

  it("builds canonical return URLs from desktop hash routes and web path routes", () => {
    expect(
      buildProviderAuthReturnUrl("t3code://app/#/settings/providers?environmentId=remote-1", {
        environmentId: "remote-1",
        instanceId: "work",
      }),
    ).toBe("t3code://app/settings/providers?environmentId=remote-1&instanceId=work");
    expect(
      buildProviderAuthReturnUrl("t3code-dev://app/#/welcome?setup=codex", {
        environmentId: "machine-id",
        instanceId: "codex",
      }),
    ).toBe("t3code-dev://app/welcome#agents:machine-id");
    expect(
      buildProviderAuthReturnUrl("https://app.t3.codes/settings/providers?environmentId=remote-1", {
        environmentId: "remote-1",
        instanceId: "work",
      }),
    ).toBe("https://app.t3.codes/settings/providers?environmentId=remote-1&instanceId=work");
    expect(
      buildProviderAuthReturnUrl("http://127.0.0.1:5173/welcome", {
        environmentId: "machine-id",
        instanceId: "codex",
      }),
    ).toBe("http://127.0.0.1:5173/welcome#agents:machine-id");
    expect(
      buildProviderAuthReturnUrl("t3code://app/#/", {
        environmentId: "machine-id",
        instanceId: "codex",
      }),
    ).toBeUndefined();
  });

  it("translates validated desktop return links to Electron hash-route URLs", () => {
    expect(
      desktopProviderAuthReturnUrl(
        "t3code://app/settings/providers?environmentId=remote-1&instanceId=work&code=secret",
        false,
      ),
    ).toBe("t3code://app/#/settings/providers?environmentId=remote-1&instanceId=work");
    expect(
      desktopProviderAuthReturnUrl("t3code-dev://app/welcome?code=secret#agents:machine-id", true),
    ).toBe("t3code-dev://app/#/welcome#agents:machine-id");
    expect(
      desktopProviderAuthReturnUrl(
        "t3code://app/#/settings/providers?instanceId=work&code=secret",
        false,
      ),
    ).toBe("t3code://app/#/settings/providers?instanceId=work");
    expect(desktopProviderAuthReturnUrl("t3code://app/welcome", true)).toBeUndefined();
    expect(desktopProviderAuthReturnUrl("t3code-dev://app/welcome", false)).toBeUndefined();
    expect(
      desktopProviderAuthReturnUrl("t3code-dev://app/auth/callback?code=clerk-code", true),
    ).toBeUndefined();
    expect(desktopProviderAuthReturnUrl("https://app.t3.codes/welcome", false)).toBeUndefined();
  });
});
