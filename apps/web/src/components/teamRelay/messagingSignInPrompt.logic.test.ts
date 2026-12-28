import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { describe, expect, it } from "vite-plus/test";

import { messagingSignInPrompt } from "./messagingSignInPrompt.logic";

const environmentId = EnvironmentId.make("laptop");
const status = (state: TeamRelayStatus["state"]): TeamRelayStatus => ({
  url: state === "not-configured" ? null : "wss://r.test/",
  pubkey: null,
  state,
  identity: null,
  detail: null,
  permissions: null,
  googleNonces: null,
  complianceSession: null,
});
const base = { anyEnvironmentConnected: true, environmentId, truSphereConfigured: true };

describe("messagingSignInPrompt", () => {
  it("asks to sign in only when the key is unbound and TruSphere can sign in", () => {
    expect(messagingSignInPrompt({ ...base, status: status("unbound") })).toEqual({
      kind: "sign-in",
      environmentId,
    });
    expect(
      messagingSignInPrompt({ ...base, status: status("unbound"), truSphereConfigured: false }),
    ).toEqual({ kind: "no-trusphere", environmentId });
  });

  it("names a missing relay address instead of offering a sign-in that can't work", () => {
    expect(messagingSignInPrompt({ ...base, status: status("not-configured") })).toEqual({
      kind: "no-relay",
    });
    expect(messagingSignInPrompt({ ...base, environmentId: null, status: null })).toEqual({
      kind: "no-relay",
    });
  });

  it("stays quiet when signed in, unreachable, still loading or offline", () => {
    for (const next of [status("connected"), status("unreachable"), null]) {
      expect(messagingSignInPrompt({ ...base, status: next })).toEqual({ kind: "hidden" });
    }
    expect(
      messagingSignInPrompt({
        ...base,
        anyEnvironmentConnected: false,
        environmentId: null,
        status: null,
      }),
    ).toEqual({ kind: "hidden" });
  });
});
