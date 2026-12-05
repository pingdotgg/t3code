import { describe, expect, it } from "vite-plus/test";
import { shouldLaunchPhoneChat } from "./phone-chat-launch";

const last = { environmentId: "mac", projectId: "halo" };

describe("shouldLaunchPhoneChat", () => {
  it("waits for the remembered project to load", () => {
    expect(shouldLaunchPhoneChat({ lastThreadProject: last }, [])).toBe(false);
    expect(
      shouldLaunchPhoneChat({ lastThreadProject: last }, [{ environmentId: "mac", id: "halo" }]),
    ).toBe(true);
  });

  it("launches straight away when there is nothing to wait for", () => {
    expect(shouldLaunchPhoneChat({}, [])).toBe(true);
    expect(
      shouldLaunchPhoneChat({ lastThreadProject: last, useLastProjectForNewThreads: false }, []),
    ).toBe(true);
  });
});
