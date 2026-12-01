import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { expect, it } from "vite-plus/test";
import { assertBrowserTunnelAvailable } from "./browserTunnelAvailability";

it("blocks unsupported browsers with actionable non-retryable guidance", () => {
  expect(() => assertBrowserTunnelAvailable(false)).toThrowError(
    expect.objectContaining({
      _tag: "ConnectionBlockedError",
      reason: "unsupported",
      hop: "device",
      detail: expect.stringContaining("HTTPS or localhost"),
    }),
  );
  expect(() => assertBrowserTunnelAvailable(false)).toThrow(ConnectionBlockedError);
  expect(() => assertBrowserTunnelAvailable(true)).not.toThrow();
});
