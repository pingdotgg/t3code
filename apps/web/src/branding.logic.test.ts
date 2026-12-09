import { describe, expect, it } from "vite-plus/test";

import { resolveSidebarLogo } from "./branding.logic";

describe("resolveSidebarLogo", () => {
  it("keeps logoUrl in light mode and uses darkLogoUrl or monochrome invert on dark surfaces", () => {
    const logo = "https://planasolutions.ai/favicon.svg";
    const darkLogo = "https://planasolutions.ai/favicon-dark.svg";

    expect(resolveSidebarLogo({ logoUrl: logo, monochromeLogo: true }, false)).toEqual({
      src: logo,
      invert: false,
    });
    expect(resolveSidebarLogo({ logoUrl: logo, monochromeLogo: true }, true)).toEqual({
      src: logo,
      invert: true,
    });
    expect(resolveSidebarLogo({ logoUrl: logo }, true)).toEqual({
      src: logo,
      invert: false,
    });
    expect(
      resolveSidebarLogo({ logoUrl: logo, darkLogoUrl: darkLogo, monochromeLogo: true }, true),
    ).toEqual({
      src: darkLogo,
      invert: false,
    });
    expect(resolveSidebarLogo({ darkLogoUrl: darkLogo }, false)).toEqual({
      src: darkLogo,
      invert: false,
    });
    expect(resolveSidebarLogo(undefined, true)).toBeNull();
    expect(resolveSidebarLogo(undefined, false)).toBeNull();
  });
});
