import { describe, expect, it } from "vite-plus/test";

import { bootServiceOfferStartTrigger } from "./bootServiceOffer.logic";
import type { BootServiceView } from "./bootServiceState";

const off = {
  kind: "ready",
  status: { _tag: "off", startsAt: "boot", turnOnRestartsServer: true },
} as const;
const eligible = {
  connected: true,
  supported: true,
  dismissed: false,
  canEnable: true,
  roomForRow: true,
  view: off,
};

describe("bootServiceOfferStartTrigger", () => {
  it("offers the boot wording for an eligible machine with the service off", () => {
    expect(bootServiceOfferStartTrigger(eligible)).toBe("boot");
  });

  it("offers the login wording even when enabling requires no restart", () => {
    expect(
      bootServiceOfferStartTrigger({
        ...eligible,
        view: {
          kind: "ready",
          status: { _tag: "off", startsAt: "login", turnOnRestartsServer: false },
        },
      }),
    ).toBe("login");
  });

  it("suppresses an off status from a disconnected machine", () => {
    expect(bootServiceOfferStartTrigger({ ...eligible, connected: false })).toBeNull();
  });

  it("suppresses an off status without the advertised capability", () => {
    expect(bootServiceOfferStartTrigger({ ...eligible, supported: false })).toBeNull();
  });

  it("suppresses an off status after a dismissal", () => {
    expect(bootServiceOfferStartTrigger({ ...eligible, dismissed: true })).toBeNull();
  });

  it("suppresses the offer on a connection that may not enable the service", () => {
    expect(bootServiceOfferStartTrigger({ ...eligible, canEnable: false })).toBeNull();
  });

  it("suppresses the offer while there is no room for the settings row", () => {
    expect(bootServiceOfferStartTrigger({ ...eligible, roomForRow: false })).toBeNull();
  });

  it.each<{ name: string; view: BootServiceView }>([
    { name: "loading", view: { kind: "loading" } },
    { name: "unknown after disconnect", view: { kind: "unknown", reason: "disconnected" } },
    { name: "unknown on an old server", view: { kind: "unknown", reason: "server-too-old" } },
    { name: "unknown after a read failure", view: { kind: "unknown", reason: "error" } },
    {
      name: "on",
      view: { kind: "ready", status: { _tag: "on", startsAt: "boot", version: "1.2.3" } },
    },
    {
      name: "installing",
      view: { kind: "ready", status: { _tag: "installing", startsAt: "boot" } },
    },
    {
      name: "needs lingering",
      view: {
        kind: "ready",
        status: {
          _tag: "needs-lingering",
          startsAt: "boot",
          lingerCommand: "sudo loginctl enable-linger dev",
        },
      },
    },
    {
      name: "failed",
      view: {
        kind: "ready",
        status: {
          _tag: "failed",
          startsAt: "boot",
          reason: "command-failed",
          detail: null,
          turnOnRestartsServer: true,
        },
      },
    },
    {
      name: "unavailable",
      view: { kind: "ready", status: { _tag: "unavailable", reason: "desktop-app-hosted" } },
    },
  ])("suppresses the offer when the view is $name", ({ view }) => {
    expect(bootServiceOfferStartTrigger({ ...eligible, view })).toBeNull();
  });
});
