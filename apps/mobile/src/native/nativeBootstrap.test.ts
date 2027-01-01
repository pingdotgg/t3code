import { expect, it } from "@effect/vitest";

import { rememberEarlySocket } from "./nativeBootstrap";

it("saves only a TLS address that opened with a DPoP token", () => {
  const saved: Array<string> = [];
  const native = { rememberEarlySocket: (url: string) => void saved.push(url) };
  const connect = (url: string, authorization: string, opens: boolean) => {
    const socket = new EventTarget();
    rememberEarlySocket(native, socket as never, url, { authorization });
    if (opens) socket.dispatchEvent(new Event("open"));
  };
  connect("wss://refused.example.test/ws", "DPoP token", false);
  connect("ws://192.168.1.20:3773/ws", "DPoP token", true);
  connect("wss://bearer.example.test/ws", "Bearer token", true);
  connect("wss://mac.example.test/ws?clientSurface=mobile", "DPoP token", true);
  expect(saved).toEqual(["wss://mac.example.test/ws?clientSurface=mobile"]);
});
