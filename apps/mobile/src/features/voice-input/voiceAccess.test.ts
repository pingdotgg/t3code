import { describe, expect, it } from "vite-plus/test";

import { pickVoiceEnvironment, updateVoiceServers, type VoiceServers } from "./voiceAccess";

const servers = (entries: Record<string, string>): VoiceServers => new Map(Object.entries(entries));

describe("updateVoiceServers", () => {
  const known = servers({ pc: "https://pc/old" });

  it("adds an offer next to the others", () => {
    expect(updateVoiceServers(known, "pop-os", { url: "https://pop/v" })).toEqual(
      servers({ pc: "https://pc/old", "pop-os": "https://pop/v" }),
    );
  });
  it("renews a known one", () => {
    expect(updateVoiceServers(known, "pc", { url: "https://pc/new" })).toEqual(
      servers({ pc: "https://pc/new" }),
    );
  });
  it("drops it when its environment stops offering it", () => {
    expect(updateVoiceServers(known, "pc", { url: null })).toEqual(servers({}));
  });
  it("changes nothing when a lookup failed or another environment has none", () => {
    expect(updateVoiceServers(known, "pc", "unknown")).toBe(known);
    expect(updateVoiceServers(known, "laptop", { url: null })).toBe(known);
    expect(updateVoiceServers(known, "pc", { url: "https://pc/old" })).toBe(known);
  });
});

describe("pickVoiceEnvironment", () => {
  const all = servers({ pc: "https://pc/v", "pop-os": "https://pop/v" });

  it.each<[string, VoiceServers, string | null, string[], string | null]>([
    ["takes the thread's own environment", all, "pop-os", ["pc", "pop-os"], "pop-os"],
    ["falls back to a connected one", all, "debian", ["debian", "pc"], "pc"],
    ["skips an own service that is not connected", all, "pop-os", ["pc"], "pc"],
    ["waits for the own one when none is connected", all, "pop-os", [], "pop-os"],
    ["takes any known one for a new chat without a connection", all, null, [], "pc"],
    ["finds nothing without services", servers({}), "pc", ["pc"], null],
    [
      "takes the cloud first, even with the thread's own environment connected",
      servers({ pc: "https://pc/v", cloud: "https://voice/d/t" }),
      "pc",
      ["pc"],
      "cloud",
    ],
    [
      "takes the cloud with no host reachable",
      servers({ cloud: "https://voice/d/t" }),
      "pc",
      [],
      "cloud",
    ],
  ])("%s", (_name, known, thread, connected, expected) => {
    expect(pickVoiceEnvironment(known, thread, connected)).toBe(expected);
  });
});
