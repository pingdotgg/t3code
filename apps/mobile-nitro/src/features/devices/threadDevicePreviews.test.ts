import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import { describe, expect, it } from "vite-plus/test";
import { selectedThreadDevicePreview, threadDevicePreviews } from "./threadDevicePreviews.ts";

describe("threadDevicePreviews", () => {
  it("filters sessions by thread and resolves device/host labels", () => {
    const threadId = ThreadId.make("t-1");
    const state = {
      hosts: [
        { id: "h1", label: "Mac mini", kind: "simlock" },
        { id: "h2", label: "Local", kind: "local" },
      ],
      hostStatuses: {},
      devices: [
        { hostId: "h1", id: "sim-1", name: "iPhone 16 Pro", version: "iOS 18.2", platform: "ios" },
        { hostId: "h2", id: "emu-1", name: "Pixel 9", version: "API 35", platform: "android" },
      ],
      sessions: [
        { hostId: "h1", deviceId: "sim-1", platform: "ios", threadId },
        { hostId: "h2", deviceId: "emu-1", platform: "android", threadId },
        { hostId: "h2", deviceId: "emu-2", platform: "android", threadId: ThreadId.make("t-2") },
      ],
    } as unknown as DeviceServiceState;

    const previews = threadDevicePreviews(state, threadId);
    expect(previews).toHaveLength(2);
    expect(previews[0]?.name).toBe("iPhone 16 Pro");
    expect(previews[0]?.serveSimOnly).toBe(true);
    expect(previews[0]?.description).toBe("iOS 18.2 · Mac mini");
    expect(selectedThreadDevicePreview(previews, previews[1]!.key)?.name).toBe("Pixel 9");
    expect(selectedThreadDevicePreview(previews, "missing")?.name).toBe("iPhone 16 Pro");
    expect(selectedThreadDevicePreview([], null)).toBeNull();
  });
});
