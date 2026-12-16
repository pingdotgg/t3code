import { describe, expect, it } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

describe("cloud public config", () => {
  it("is never enabled in this build, so no sign-in or relay surface can appear", () => {
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig().relay.url).toBeNull();
    expect(resolveCloudPublicConfig().clerk.publishableKey).toBeNull();
  });
});
