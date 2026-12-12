import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findPortForward, forwardedUrl } from "./portForwards";

describe("forwarded addresses", () => {
  const forward = {
    environmentId: EnvironmentId.make("env-remote"),
    remotePort: 3991,
    localPort: 45000,
  };

  it.each([
    [45000, "http://design.localhost:45000/docs?x=1#top"],
    [80, "http://design.localhost:80/docs?x=1#top"],
  ])("preserves the iter8 page address while setting the port to %i", (localPort, expected) => {
    expect(
      forwardedUrl({ ...forward, localPort }, "http://design.localhost:3991/docs?x=1#top"),
    ).toBe(expected);
  });

  it("keeps routing ordinary and unspecified addresses through localhost", () => {
    expect(forwardedUrl(forward, "https://example.com:3991/docs?x=1#top")).toBe(
      "https://localhost:45000/docs?x=1#top",
    );
    expect(forwardedUrl(forward)).toBe("http://localhost:45000/");
  });

  it("only treats iter8 page URLs as port lookups while keeping numeric lookups", () => {
    expect(findPortForward([forward], forward.environmentId, 3991)).toEqual(forward);
    expect(
      findPortForward([forward], forward.environmentId, "http://design.localhost:3991/docs"),
    ).toEqual(forward);
    expect(
      findPortForward([forward], forward.environmentId, "http://example.com:3991/docs"),
    ).toBeUndefined();
  });
});
