import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadAllowsProviderSwitch } from "./thread-provider-switching";

function projectionWithSession(supportsProviderSwitchingViaHandoff: boolean) {
  return {
    thread: { id: "thread", activeProviderThreadId: "provider-thread" },
    runs: [],
    providerThreads: [
      { id: "provider-thread", appThreadId: "thread", providerSessionId: "provider-session" },
    ],
    providerSessions: [
      {
        id: "provider-session",
        status: "running",
        capabilities: { sessions: { supportsProviderSwitchingViaHandoff } },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("threadAllowsProviderSwitch", () => {
  it("locks the provider only once a loaded session cannot hand off", () => {
    expect(threadAllowsProviderSwitch(null)).toBe(true);
    expect(threadAllowsProviderSwitch(projectionWithSession(false))).toBe(false);
  });
});
