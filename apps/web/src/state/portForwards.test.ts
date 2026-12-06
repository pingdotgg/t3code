import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./session", () => ({
  environmentSession: {
    transportSessionAtom: () => Atom.make(AsyncResult.success(Option.some({}))),
  },
}));

const { findPortForward, forwardedUrl, forwardLocalitiesAtom } = await import("./portForwards");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

describe("forward locality", () => {
  it("probes again after a failed probe instead of staying unknown", async () => {
    vi.useFakeTimers();
    const sharesLoopback = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("tunnel dial refused"))
      .mockResolvedValue(false);
    vi.stubGlobal("window", { desktopBridge: { preview: { sharesLoopback } } });
    const registry = AtomRegistry.make();
    const environmentId = EnvironmentId.make("env-remote");
    const atom = forwardLocalitiesAtom(JSON.stringify([environmentId]));
    const unmount = registry.mount(atom);

    await vi.advanceTimersByTimeAsync(0);
    expect(sharesLoopback).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sharesLoopback).toHaveBeenCalledTimes(2);
    expect(registry.get(atom)).toEqual(["remote"]);
    unmount();
  });
});
