import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { UNRESPONSIVE_HOST_HINT } from "./network.ts";
import { isTransportConnectionErrorMessage } from "./transport.ts";

describe("isTransportConnectionErrorMessage", () => {
  it("returns true for React Native disconnected socket errors", () => {
    expect(
      isTransportConnectionErrorMessage(
        "The operation couldn't be completed. Socket is not connected",
      ),
    ).toBe(true);
  });

  it("recognizes connection errors that carry a hint", () => {
    expect(
      isTransportConnectionErrorMessage(
        `Mac mini stopped responding for 20s. ${mSource(UNRESPONSIVE_HOST_HINT)}`,
      ),
    ).toBe(true);
    expect(
      isTransportConnectionErrorMessage(
        "Your ChatGPT connection expired or was disconnected. Sign in again.",
      ),
    ).toBe(false);
  });
});
