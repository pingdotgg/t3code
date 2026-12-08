import { describe, expect, it } from "vite-plus/test";

import { BUILT_IN_FAVICON_HREF, resolvePolicyBranding, resolveSidebarLogo } from "./branding.logic";

describe("resolvePolicyBranding", () => {
  it("names the app and sets its logo and favicon from the policy", () => {
    expect(
      resolvePolicyBranding(
        { shell: "plana", appName: "Plana", logoUrl: "https://cdn.example.com/plana.svg" },
        "T3 Code (Dev)",
      ),
    ).toEqual({
      displayName: "Plana",
      logoUrl: "https://cdn.example.com/plana.svg",
      faviconHref: "https://cdn.example.com/plana.svg",
    });
  });

  it("keeps T3 Code's name and favicon without a policy or when it names neither", () => {
    const builtIn = {
      displayName: "T3 Code (Dev)",
      logoUrl: null,
      faviconHref: BUILT_IN_FAVICON_HREF,
    };
    expect(resolvePolicyBranding(undefined, "T3 Code (Dev)")).toEqual(builtIn);
    expect(resolvePolicyBranding({ shell: "plana" }, "T3 Code (Dev)")).toEqual(builtIn);
  });
});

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
    expect(resolveSidebarLogo(undefined, true)).toBeNull();
  });
});
