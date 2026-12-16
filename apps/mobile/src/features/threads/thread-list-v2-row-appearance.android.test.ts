import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 0.5 },
}));

import { ANDROID_SHAPE } from "../../lib/designTokens";
import { getMobileThemeVariables } from "../../lib/mobileTheme";
import * as iosAppearance from "./thread-list-row-appearance";
import * as androidAppearance from "./thread-list-row-appearance.android";

describe("thread-list-row-appearance.android", () => {
  const theme = getMobileThemeVariables("t3-code", "dark");

  it("uses 12dp horizontal and 9dp vertical inner row padding with 4dp container margin (16dp edge alignment) and 16dp preview padding on Android", () => {
    expect(androidAppearance.THREAD_LIST_ROW_CONTENT_CLASS_NAME).toBe("");
    expect(androidAppearance.THREAD_LIST_ROW_CONTENT_STYLE).toEqual({
      paddingHorizontal: 12,
      paddingVertical: 9,
    });
    expect(androidAppearance.THREAD_LIST_PREVIEW_ROW_CONTENT_STYLE).toEqual({
      paddingHorizontal: 16,
      paddingVertical: 9,
    });
    expect(androidAppearance.THREAD_LIST_SLIM_ROW_CONTENT_STYLE).toEqual({
      paddingHorizontal: 12,
      paddingVertical: 8,
      minHeight: 44,
      gap: 12,
    });
    expect(
      androidAppearance.THREAD_LIST_SIDEBAR_ROW_CONTAINER_STYLE.marginHorizontal +
        androidAppearance.THREAD_LIST_ROW_CONTENT_STYLE.paddingHorizontal,
    ).toBe(16);
    expect(androidAppearance.THREAD_LIST_ROW_DIVIDER_CLASS_NAME).toBeNull();
    expect(androidAppearance.THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME).toBe("font-t3-medium");
    expect(androidAppearance.THREAD_LIST_ROW_DURATION_FONT_WEIGHT).toBe("500");
  });

  it("uses the same ANDROID_SHAPE.large filled shape and inset in Home and sidebar lists", () => {
    const homeIdle = androidAppearance.getThreadListRowAppearance(theme, false, false);
    const homeSelected = androidAppearance.getThreadListRowAppearance(theme, false, true);
    const sidebarIdle = androidAppearance.getThreadListRowAppearance(theme, true, false);
    const sidebarSelected = androidAppearance.getThreadListRowAppearance(theme, true, true);

    for (const row of [homeIdle, homeSelected, sidebarIdle, sidebarSelected]) {
      expect(row.style.borderRadius).toBe(ANDROID_SHAPE.large);
      expect(row.style.borderWidth).toBeUndefined();
      expect(row.style.borderColor).toBeUndefined();
      expect(row.swipeContainerStyle).toEqual({
        borderRadius: ANDROID_SHAPE.large,
        overflow: "hidden",
        marginHorizontal: 4,
        marginVertical: 2,
      });
    }

    expect(homeSelected.style.backgroundColor).toBe(theme["--color-thread-selected"]);
    expect(sidebarSelected.style.backgroundColor).toBe(theme["--color-thread-selected"]);
    expect(sidebarSelected.cardStyle).toMatchObject({
      borderRadius: ANDROID_SHAPE.large,
      paddingHorizontal: 12,
      paddingVertical: 9,
    });
    expect(
      androidAppearance.THREAD_LIST_SIDEBAR_ROW_CONTAINER_STYLE.marginHorizontal +
        androidAppearance.THREAD_LIST_SIDEBAR_ROW_STYLE.paddingHorizontal,
    ).toBe(16);
  });

  it("uses 20dp leading and 16dp meta/trailing icons scaled by control and font scale", () => {
    const base = androidAppearance.getThreadListRowIconSizing({
      titleFontSize: 16,
      metadataFontSize: 13,
      fontScale: 1,
      controlScale: 1,
    });
    expect(base.projectIconSize).toBe(20);
    expect(base.machineIconSize).toBe(16);
    expect(base.metaIconSize).toBe(16);
    expect(base.statusIconSize).toBe(16);
    expect(base.providerIconSize).toBe(16);
    expect(base.earlierProviderIconSize).toBe(16);
    expect(base.trailingBadgeIconSize).toBe(16);
    expect(base.sectionChevronSize).toBe(16);
    expect(base.leadingGap).toBe(12);
    expect(base.titleLineStyle).toEqual({ gap: 12 });
    expect(base.metadataLineStyle).toEqual({ gap: 8, marginTop: 3 });
    expect(base.belowTitleStyle).toEqual({ marginTop: 3 });
    expect(base.previewListStyle).toEqual({ gap: 3 });

    const scaled = androidAppearance.getThreadListRowIconSizing({
      titleFontSize: 20,
      metadataFontSize: 16,
      fontScale: 1.2,
      controlScale: 1.25,
    });
    expect(scaled.projectIconSize).toBe(30);
    expect(scaled.metaIconSize).toBe(24);
    expect(scaled.statusIconSize).toBe(24);
  });

  it("leaves iOS row appearance and icon sizes unchanged", () => {
    expect(iosAppearance.THREAD_LIST_ROW_CONTENT_CLASS_NAME).toBe("px-5 py-2.5");
    expect(iosAppearance.THREAD_LIST_ROW_CONTENT_STYLE).toBeUndefined();
    expect(iosAppearance.THREAD_LIST_PREVIEW_ROW_CONTENT_STYLE).toBeUndefined();
    expect(iosAppearance.THREAD_LIST_SLIM_ROW_CONTENT_STYLE).toBeUndefined();
    expect(iosAppearance.THREAD_LIST_ROW_DIVIDER_CLASS_NAME).toBe("ml-5 h-px bg-border-subtle");
    expect(iosAppearance.THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME).toBe("font-t3-bold");
    expect(iosAppearance.THREAD_LIST_ROW_DURATION_FONT_WEIGHT).toBe("700");

    const sidebarSelected = iosAppearance.getThreadListRowAppearance(theme, true, true);
    expect(sidebarSelected.style?.borderRadius).toBe(12);
    expect(sidebarSelected.style?.borderWidth).toBe(0.5);

    const iosIcons = iosAppearance.getThreadListRowIconSizing({
      titleFontSize: 16,
      metadataFontSize: 13,
      fontScale: 1,
      controlScale: 1,
    });
    expect(iosIcons.projectIconSize).toBe(20);
    expect(iosIcons.machineIconSize).toBe(13);
    expect(iosIcons.metaIconSize).toBe(12);
    expect(iosIcons.statusIconSize).toBe(13);
    expect(iosIcons.providerIconSize).toBe(14);
    expect(iosIcons.earlierProviderIconSize).toBe(12);
    expect(iosIcons.trailingBadgeIconSize).toBe(11);
    expect(iosIcons.sectionChevronSize).toBe(10);
    expect(iosIcons.leadingGap).toBe(8);
    expect(iosIcons.titleLineStyle).toBeUndefined();
    expect(iosIcons.metadataLineStyle).toBeUndefined();
  });
});
