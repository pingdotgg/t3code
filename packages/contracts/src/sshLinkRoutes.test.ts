import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SshLinkRoute, SshLinkRoutesState } from "./sshLinkRoutes.ts";

const decodeRoute = Schema.decodeUnknownSync(SshLinkRoute);
const decodeState = Schema.decodeUnknownSync(SshLinkRoutesState);

const shared = {
  key: "devbox",
  target: { alias: "devbox", hostname: "devbox.example", username: null, port: null },
  localPort: 23456,
  remotePort: 34567,
  previousLocalPorts: [],
  previousRemotePorts: [],
} as const;

describe("SshLinkRoute", () => {
  it.each([
    {
      name: "unavailable with a reason",
      route: { status: "unavailable", reason: "auth" },
      ok: true,
    },
    {
      name: "unavailable with the exposed reason",
      route: { status: "unavailable", reason: "exposed" },
      ok: true,
    },
    {
      name: "unavailable with the unverified reason",
      route: { status: "unavailable", reason: "unverified" },
      ok: true,
    },
    { name: "ready without a reason", route: { status: "ready" }, ok: true },
    { name: "starting without a reason", route: { status: "starting" }, ok: true },
    { name: "unavailable without a reason", route: { status: "unavailable" }, ok: false },
    {
      name: "unavailable with an unknown reason",
      route: { status: "unavailable", reason: "x" },
      ok: false,
    },
    { name: "ready with a reason", route: { status: "ready", reason: "auth" }, ok: false },
    { name: "starting with a reason", route: { status: "starting", reason: "exited" }, ok: false },
    { name: "an unknown status", route: { status: "stopped" }, ok: false },
  ])("decoding $name succeeds: $ok", ({ route, ok }) => {
    const decode = () => decodeRoute({ ...shared, ...route });
    if (ok) {
      expect(decode).not.toThrow();
    } else {
      expect(decode).toThrow();
    }
  });

  it("keeps the reason on an unavailable route", () => {
    const decoded = decodeRoute({ ...shared, status: "unavailable", reason: "no-local-server" });
    expect(decoded.status === "unavailable" && decoded.reason).toBe("no-local-server");
  });

  it("rejects a non-integer port", () => {
    expect(() => decodeRoute({ ...shared, status: "ready", localPort: 1.5 })).toThrow();
  });

  it("rejects a state carrying one invalid route", () => {
    const state = {
      enabled: true,
      routes: [
        { ...shared, status: "ready" },
        { ...shared, status: "unavailable" },
      ],
    };
    expect(() => decodeState(state)).toThrow();
  });
});
