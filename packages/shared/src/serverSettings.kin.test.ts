import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { applyServerSettingsPatch } from "./serverSettings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

it("copies outside wakes by default, and only the host's own file turns that off", () => {
  expect(DEFAULT_SERVER_SETTINGS).toMatchObject({
    kinSessionFork: true,
    kinForkShortCache: false,
  });
  expect(decodeServerSettings({}).kinSessionFork).toBe(true);
  const hostOff = decodeServerSettings({ kinSessionFork: false });
  expect(hostOff.kinSessionFork).toBe(false);
  // A client patch can neither turn the default off nor turn a host's off back on.
  for (const current of [DEFAULT_SERVER_SETTINGS, hostOff]) {
    const patch = decodeClientServerSettingsPatch({ kinSessionFork: !current.kinSessionFork });
    expect(applyServerSettingsPatch(current, patch).kinSessionFork).toBe(current.kinSessionFork);
  }
});

it("keeps the host's copy switches out of every settings patch a client can send", () => {
  const sent = { kinSessionFork: false, kinForkShortCache: true, kinSessionCarry: false };
  for (const decode of [decodeServerSettingsPatch, decodeClientServerSettingsPatch]) {
    const patch = decode(sent);
    expect(Object.keys(patch)).toEqual(["kinSessionCarry"]);
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      kinSessionFork: true,
      kinForkShortCache: false,
    };
    expect(applyServerSettingsPatch(current, patch)).toMatchObject({
      kinSessionFork: true,
      kinForkShortCache: false,
      kinSessionCarry: false,
    });
  }
});
