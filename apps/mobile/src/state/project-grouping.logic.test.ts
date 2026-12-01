import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";

describe("mobile project grouping", () => {
  it("keeps worktrees of one repository apart when the user never chose a mode, as web does", () => {
    expect(DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS.sidebarProjectGroupingMode).toBe("separate");
    expect(resolveMobileProjectGroupingSettings({}).sidebarProjectGroupingMode).toBe("separate");
  });

  it("follows the same default as the clients' settings", () => {
    expect(resolveMobileProjectGroupingSettings({}).sidebarProjectGroupingMode).toBe(
      DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
    );
  });

  it("honours a stored mode over the default", () => {
    expect(
      resolveMobileProjectGroupingSettings({ projectGroupingMode: "repository_path" })
        .sidebarProjectGroupingMode,
    ).toBe("repository_path");
  });

  it.each([
    [true, "repository"],
    [false, "separate"],
  ] as const)("reads the legacy grouping flag %s as %s", (projectGroupingEnabled, mode) => {
    expect(
      resolveMobileProjectGroupingSettings({ projectGroupingEnabled }).sidebarProjectGroupingMode,
    ).toBe(mode);
  });
});
