import { Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isSafeExternalUrl,
  tryOpenAppDeepLink,
  tryOpenExternalUrl,
  tryOpenWebLink,
} from "./openExternalUrl";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
}));

const openURL = vi.mocked(Linking.openURL);

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tryOpenExternalUrl", () => {
  it("keeps provider sign-in URLs unchanged and out of failure logs", async () => {
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?state=private-state&code_challenge=private-challenge&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2F";
    openURL.mockRejectedValue(new Error(`Cannot open ${url}`));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(tryOpenExternalUrl(url, "provider-auth")).resolves.toBe(false);

    expect(openURL).toHaveBeenCalledWith(url);
    const diagnostics = JSON.stringify(consoleError.mock.calls);
    expect(diagnostics).toContain("accounts.google.com");
    expect(diagnostics).not.toContain("private-state");
    expect(diagnostics).not.toContain("private-challenge");
    expect(diagnostics).not.toContain("43123");
  });

  it("rejects unsafe and internal app URL schemes before calling Linking.openURL", async () => {
    openURL.mockResolvedValue(undefined);
    for (const url of [
      "mncode://pair?token=secret",
      "t3code://pair?token=secret",
      "t3code-dev://settings",
      "intent://scan/#Intent;end",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "shortcuts://run-shortcut?name=exfil",
      "sms:+15551234567",
      "data:text/html,hi",
      "/relative/path",
      "",
    ]) {
      expect(isSafeExternalUrl(url)).toBe(false);
      await expect(tryOpenExternalUrl(url, "mcp-app")).resolves.toBe(false);
    }
    expect(openURL).not.toHaveBeenCalled();

    for (const url of [
      "https://example.com/path",
      "http://localhost:3000/",
      "mailto:team@example.com",
      "tel:+15551234567",
    ]) {
      expect(isSafeExternalUrl(url)).toBe(true);
      await expect(tryOpenExternalUrl(url, "external-link")).resolves.toBe(true);
    }
    expect(openURL).toHaveBeenCalledTimes(4);
  });
});

describe("tryOpenAppDeepLink", () => {
  it("opens only mncode/t3code app schemes for internal widget taps", async () => {
    openURL.mockResolvedValue(undefined);
    await expect(tryOpenAppDeepLink("mncode://settings/usage")).resolves.toBe(true);
    await expect(tryOpenAppDeepLink("t3code-dev://settings/usage")).resolves.toBe(true);
    await expect(tryOpenAppDeepLink("https://example.com")).resolves.toBe(false);
    await expect(tryOpenAppDeepLink("intent://x#Intent;end")).resolves.toBe(false);
    expect(openURL).toHaveBeenCalledTimes(2);
  });
});

describe("tryOpenWebLink", () => {
  it("opens web, mail and phone links only", async () => {
    openURL.mockResolvedValue(undefined);
    for (const url of ["https://example.com/a", "HTTP://example.com", "mailto:a@example.com"]) {
      await expect(tryOpenWebLink(url, "pull-request")).resolves.toBe(true);
    }
    for (const url of ["otherapp://open", "intent://x#Intent;end", "/owner/repo", ""]) {
      await expect(tryOpenWebLink(url, "pull-request")).resolves.toBe(false);
    }
    expect(openURL).toHaveBeenCalledTimes(3);
  });
});
