import { describe, expect, it } from "vite-plus/test";

import { BridgeOperationError, PolicyGate } from "./policyGate.ts";

const errorOf = (run: () => void): BridgeOperationError => {
  try {
    run();
  } catch (error) {
    if (error instanceof BridgeOperationError) return error;
    throw error;
  }
  throw new Error("Expected the policy gate to refuse this request.");
};

describe("PolicyGate", () => {
  it("refuses privileged and non-http schemes", () => {
    const gate = new PolicyGate();
    for (const url of [
      "about:config",
      "chrome://settings",
      "file:///etc/passwd",
      "moz-extension://abc/popup.html",
      "view-source:https://example.com",
      "javascript:alert(1)",
      "data:text/html,hello",
    ]) {
      const error = errorOf(() => gate.checkUrl(url));
      expect(error.tag).toBe("PreviewAutomationExecutionError");
    }
    expect(() => gate.checkUrl("https://example.com/path")).not.toThrow();
  });

  it("refuses built-in password managers and Firefox account hosts", () => {
    const gate = new PolicyGate();
    for (const url of [
      "https://accounts.firefox.com/settings",
      "https://vault.bitwarden.com/#/login",
      "https://my.1password.com/signin",
      "https://lastpass.com/login",
    ]) {
      const error = errorOf(() => gate.checkUrl(url));
      expect(error.message).toContain("never drives");
    }
    expect(() => gate.checkUrl("https://example.com")).not.toThrow();
  });

  it("refuses containers the user has not checked", () => {
    const gate = new PolicyGate({ authorizedContainerIds: ["firefox-container-1"] });
    expect(() => gate.requireContainer("firefox-container-1")).not.toThrow();
    const error = errorOf(() => gate.requireContainer("firefox-container-2"));
    expect(error.tag).toBe("PreviewAutomationExecutionError");
    expect(error.detail).toMatchObject({ containerUnauthorized: true });
    expect(() => gate.requireContainer(undefined)).toThrow();
  });

  it("blocks every new request at once while the kill switch is on", () => {
    const gate = new PolicyGate({ paused: true });
    const error = errorOf(() =>
      gate.checkRequest({ operation: "snapshot", currentUrl: "https://example.com" }),
    );
    expect(error.tag).toBe("PreviewAutomationControlInterruptedError");
    expect(error.detail).toMatchObject({ reason: "interrupted" });

    gate.setPaused(false);
    expect(() =>
      gate.checkRequest({ operation: "snapshot", currentUrl: "https://example.com" }),
    ).not.toThrow();
  });

  it("applies the user denylist unless the user also allows the host", () => {
    const gate = new PolicyGate({ denylist: ["internal.example", "*.corp.example"] });
    expect(() => gate.checkUrl("https://app.internal.example")).toThrow();
    expect(() => gate.checkUrl("https://wiki.corp.example")).toThrow();

    gate.apply({ allowlist: ["app.internal.example"] });
    expect(() => gate.checkUrl("https://app.internal.example")).not.toThrow();
  });

  it("still allows closing and navigating away from a page blocked later", () => {
    const gate = new PolicyGate();
    expect(() =>
      gate.checkRequest({ operation: "close", currentUrl: "https://vault.bitwarden.com" }),
    ).not.toThrow();
    expect(() =>
      gate.checkRequest({
        operation: "navigate",
        url: "https://example.com",
        currentUrl: "https://vault.bitwarden.com",
      }),
    ).not.toThrow();
    expect(() =>
      gate.checkRequest({ operation: "click", currentUrl: "https://vault.bitwarden.com" }),
    ).toThrow();
  });

  it("normalizes ports, credentials, and bracketed IPv6 in user rules", () => {
    const gate = new PolicyGate({
      denylist: ["localhost:3000", "https://admin.corp:8443/secret", "user@blocked.example:9443"],
    });
    expect(() => gate.checkUrl("http://localhost:3000/")).toThrow(/blocked/);
    expect(() => gate.checkUrl("https://admin.corp:8443/")).toThrow(/blocked/);
    expect(() => gate.checkUrl("https://blocked.example/")).toThrow(/blocked/);
    expect(gate.isUrlAllowed("https://example.com:8443")).toBe(true);
    expect(gate.isUrlAllowed("https://vault.bitwarden.com")).toBe(false);
    expect(gate.isUrlAllowed(null)).toBe(true);

    const ipv6 = new PolicyGate({ denylist: ["[::1]:8443"] });
    expect(ipv6.isUrlAllowed("http://[::1]:8443/")).toBe(false);
    expect(ipv6.isUrlAllowed("https://example.com")).toBe(true);
    const bareIpv6 = new PolicyGate({ denylist: ["2001:db8::1"] });
    expect(bareIpv6.isUrlAllowed("https://example.com")).toBe(true);
  });

  it("rejects requests for a container after it is revoked", () => {
    const gate = new PolicyGate({ authorizedContainerIds: ["work"] });
    gate.revokeContainer("work");
    const error = errorOf(() =>
      gate.checkRequest({
        operation: "click",
        containerId: "work",
        currentUrl: "https://example.com",
      }),
    );
    expect(error.tag).toBe("PreviewAutomationExecutionError");
    expect(error.detail).toMatchObject({ containerUnauthorized: true });
  });
});
