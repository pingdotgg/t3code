import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";

import {
  newSimlockDeviceHost,
  planSimlockDeviceHostSave,
} from "./simlockDeviceHostsSettings.logic";

const host = {
  ...newSimlockDeviceHost("simlock"),
  gatewayUrl: "https://gateway.example.ts.net:4700",
  agentToken: "agent",
};

describe("Simlock device host settings", () => {
  it("saves the shared fields everywhere and each environment's own token, if it has one", () => {
    const mbp = "mbp" as EnvironmentId;
    const cups = "cups" as EnvironmentId;
    const environments = [
      { environmentId: mbp, label: "mbp", hosts: [{ ...host, agentToken: "<redacted>" }] },
      { environmentId: cups, label: "cups", hosts: [] },
    ];
    const draft = { ...host, label: "Pool", agentToken: "" };

    expect(
      planSimlockDeviceHostSave(environments, draft, new Map([[mbp, { kind: "saved" }]])),
    ).toEqual({
      patches: [
        { environmentId: mbp, hosts: [{ ...draft, agentToken: "<redacted>" }] },
        { environmentId: cups, hosts: [{ ...draft, agentToken: "" }] },
      ],
    });
    expect(
      planSimlockDeviceHostSave(
        environments,
        draft,
        new Map([
          [mbp, { kind: "saved" }],
          [cups, { kind: "new", value: " cups-token " }],
        ]),
      ),
    ).toEqual({
      patches: [
        { environmentId: mbp, hosts: [{ ...draft, agentToken: "<redacted>" }] },
        { environmentId: cups, hosts: [{ ...draft, agentToken: "cups-token" }] },
      ],
    });
    const reference = { provider: SecretProviderId.make("homelab"), reference: "simlock#token" };
    expect(
      planSimlockDeviceHostSave(
        environments,
        draft,
        new Map([[cups, { kind: "new", value: reference }]]),
      ),
    ).toMatchObject({
      patches: [{}, { environmentId: cups, hosts: [{ ...draft, agentToken: reference }] }],
    });
  });
});
