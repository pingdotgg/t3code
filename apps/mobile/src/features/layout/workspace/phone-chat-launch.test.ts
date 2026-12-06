import { describe, expect, it } from "vite-plus/test";
import { shouldLaunchPhoneChat, type PhoneChatLaunchConnectionState } from "./phone-chat-launch";

const last = { environmentId: "mac", projectId: "halo" };

function readyConnections(
  overrides: Partial<PhoneChatLaunchConnectionState> = {},
): PhoneChatLaunchConnectionState {
  return {
    isLoadingConnections: false,
    shellCachesRead: true,
    networkStatus: "online",
    hasSyncingConnectedEnvironment: false,
    environments: [{ environmentId: "mac", isEnabled: true, connectionState: "connected" }],
    rememberedShellPending: false,
    ...overrides,
  };
}

describe("shouldLaunchPhoneChat", () => {
  it("waits for connection catalog and cached shells before launching", () => {
    expect(shouldLaunchPhoneChat({}, [], readyConnections({ isLoadingConnections: true }))).toBe(
      false,
    );
    expect(shouldLaunchPhoneChat({}, [], readyConnections({ shellCachesRead: false }))).toBe(false);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [{ environmentId: "mac", id: "halo" }],
        readyConnections({ isLoadingConnections: true }),
      ),
    ).toBe(false);
  });

  it("waits for initial connection and shell sync when no remembered project is set", () => {
    expect(
      shouldLaunchPhoneChat(
        {},
        [],
        readyConnections({
          environments: [{ environmentId: "mac", isEnabled: true, connectionState: "connecting" }],
        }),
      ),
    ).toBe(false);
    expect(
      shouldLaunchPhoneChat({}, [], readyConnections({ hasSyncingConnectedEnvironment: true })),
    ).toBe(false);
    expect(shouldLaunchPhoneChat({}, [], readyConnections())).toBe(true);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last, useLastProjectForNewThreads: false },
        [],
        readyConnections(),
      ),
    ).toBe(true);
  });

  it("waits for the remembered project while its environment is connecting or syncing", () => {
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({
          environments: [{ environmentId: "mac", isEnabled: true, connectionState: "connecting" }],
        }),
      ),
    ).toBe(false);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({ rememberedShellPending: true }),
      ),
    ).toBe(false);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [{ environmentId: "mac", id: "halo" }],
        readyConnections({
          environments: [{ environmentId: "mac", isEnabled: true, connectionState: "connecting" }],
        }),
      ),
    ).toBe(true);
  });

  it("falls back instead of stalling when the remembered environment is missing, failed, or ready without that project", () => {
    // Environment was removed or disabled
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({ environments: [] }),
      ),
    ).toBe(true);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({
          environments: [{ environmentId: "mac", isEnabled: false, connectionState: "connecting" }],
        }),
      ),
    ).toBe(true);
    // Environment failed / disconnected / reconnecting
    for (const connectionState of [
      "error",
      "offline",
      "unsupported",
      "available",
      "reconnecting",
    ] as const) {
      expect(
        shouldLaunchPhoneChat(
          { lastThreadProject: last },
          [],
          readyConnections({
            environments: [{ environmentId: "mac", isEnabled: true, connectionState }],
          }),
        ),
      ).toBe(true);
    }
    // Environment is connected and finished syncing, but the remembered project no longer exists
    expect(shouldLaunchPhoneChat({ lastThreadProject: last }, [], readyConnections())).toBe(true);
    // Device is offline
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({
          networkStatus: "offline",
          hasSyncingConnectedEnvironment: true,
          rememberedShellPending: true,
        }),
      ),
    ).toBe(true);
  });

  it("still waits for other connecting environments before falling back to the picker", () => {
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({
          environments: [
            { environmentId: "mac", isEnabled: true, connectionState: "error" },
            { environmentId: "linux", isEnabled: true, connectionState: "connecting" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      shouldLaunchPhoneChat(
        { lastThreadProject: last },
        [],
        readyConnections({
          environments: [
            { environmentId: "mac", isEnabled: true, connectionState: "error" },
            { environmentId: "linux", isEnabled: true, connectionState: "connected" },
          ],
        }),
      ),
    ).toBe(true);
  });
});
