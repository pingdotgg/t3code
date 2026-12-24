import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { deviceSourceForm, planDeviceSourceSave } from "./form.ts";
import type { DeviceSourceMember } from "./rows.ts";

const pool: SimlockDeviceHostConfig = {
  kind: "simlock",
  id: "pool",
  label: "Pool",
  gatewayUrl: "https://gateway.example.ts.net:4700",
  agentToken: "<redacted>",
  maxLeases: 2,
  maxLeaseMinutes: 60,
};
const member = (id: string, hosts: SimlockDeviceHostConfig[]): DeviceSourceMember => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  settings: {
    enableDeviceSupport: true,
    deviceHosts: [],
    easDeviceHosts: [],
    simlockDeviceHosts: hosts,
  },
  simlockLocked: false,
  state: undefined,
});

it("keeps a stored token until it is replaced or cleared, on each environment alone", () => {
  const members = [member("mac", [pool]), member("box", [])];
  const form = deviceSourceForm(pool, members);
  const tokensAfter = (tokens: typeof form.tokens) => {
    const plan = planDeviceSourceSave(
      { original: pool, isNew: false, form: { ...form, tokens }, members, sourcesOf: () => [] },
      mSource,
    );
    if ("problem" in plan) throw new Error(plan.problem);
    return plan.patches.map(({ patch }) => patch.simlockDeviceHosts?.[0]?.agentToken);
  };
  const [mac, box] = members.map(({ environmentId }) => environmentId);
  const typed = (text: string, stored: boolean) => ({ secret: { sourceId: null, text }, stored });
  expect(tokensAfter(form.tokens)).toEqual(["<redacted>", ""]);
  expect(tokensAfter(new Map(form.tokens).set(box!, typed(" new ", false)))).toEqual([
    "<redacted>",
    "new",
  ]);
  expect(tokensAfter(new Map(form.tokens).set(mac!, typed("", false)))).toEqual(["", ""]);
  // An environment that connected after the form opened.
  expect(tokensAfter(new Map())).toEqual(["<redacted>", ""]);
});
