import { describe, expect, it } from "@effect/vitest";
import { Message, MessageType } from "dbus-next";

import {
  isLinuxSystemTrayHostAvailable,
  linuxSystemTrayHostIsRegistered,
} from "./LinuxSystemTrayHost.ts";

describe("LinuxSystemTrayHost", () => {
  it("detects known tray host service names", () => {
    expect(linuxSystemTrayHostIsRegistered(["org.kde.StatusNotifierWatcher"])).toBe(true);
    expect(linuxSystemTrayHostIsRegistered(["org.freedesktop.DBus"])).toBe(false);
  });

  it("queries dbus for tray hosts", async () => {
    const available = await isLinuxSystemTrayHostAvailable({
      call: async () =>
        new Message({
          type: MessageType.METHOD_RETURN,
          replySerial: "1",
          body: [["org.kde.StatusNotifierWatcher", "org.freedesktop.DBus"]],
        }),
    } as never);
    expect(available).toBe(true);
  });
});
