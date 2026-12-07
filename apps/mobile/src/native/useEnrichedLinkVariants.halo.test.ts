import { describe, expect, it } from "vite-plus/test";

import {
  haloChipIcon,
  haloLinkVariantDecoration,
  haloThreadLinkCustomization,
} from "./useEnrichedLinkVariants.halo";

describe("useEnrichedLinkVariants.halo", () => {
  it("strips the leading icon from inline thread links while keeping the chip accent", () => {
    const base = {
      icon: 123,
      chip: { accent: "#009c96", tintsIcon: true },
    };
    expect(haloThreadLinkCustomization(base)).toEqual({
      icon: undefined,
      chip: { accent: "#009c96", tintsIcon: true },
    });
    expect(haloThreadLinkCustomization(undefined)).toBeUndefined();
  });

  it("ignores project favicon overrides on chips", () => {
    const base = {
      icon: 123,
      chip: { accent: "#009c96", tintsIcon: true },
    };
    expect(haloChipIcon(base)).toBe(base);
    expect(haloChipIcon(undefined)).toBeUndefined();
  });

  it("keeps icon-less wrapping links plain instead of turning them into pills", () => {
    expect(haloLinkVariantDecoration({ label: undefined }, { iconUri: undefined })).toEqual({});
    expect(
      haloLinkVariantDecoration(
        { label: undefined },
        { iconUri: "file:///icon.png", iconTintColor: "#009c96" },
      ),
    ).toEqual({
      inlineIcon: { iconUri: "file:///icon.png", iconTintColor: "#009c96" },
    });
    expect(haloLinkVariantDecoration({ label: "file.ts" }, { iconUri: undefined })).toEqual({
      pill: {
        borderColor: "transparent",
        borderWidth: 0,
        borderRadius: 6,
        paddingHorizontal: 5,
        paddingVertical: 2,
      },
    });
  });
});
