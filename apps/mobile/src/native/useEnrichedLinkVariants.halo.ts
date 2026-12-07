import type { MarkdownLinkCustomization } from "./SelectableMarkdownText.types";

const LINK_PILL_STYLE = {
  borderColor: "transparent",
  borderWidth: 0,
  borderRadius: 6,
  paddingHorizontal: 5,
  paddingVertical: 2,
} as const;

/**
 * Halo renders inline thread links as clean accented links without a leading icon or project badge.
 */
export function haloThreadLinkCustomization(
  customization: MarkdownLinkCustomization | undefined,
): MarkdownLinkCustomization | undefined {
  if (!customization) return undefined;
  return {
    ...customization,
    icon: undefined,
  };
}

/**
 * Halo keeps each chip's own icon instead of replacing it with the target thread's project favicon
 * (which shows T3's logo badge in forks and monogram squares mid-sentence).
 */
export function haloChipIcon(
  customization: MarkdownLinkCustomization | undefined,
): MarkdownLinkCustomization | undefined {
  return customization;
}

/**
 * Links with their own wrapping text (`label === undefined`) never become unbreakable pills even
 * when they have no leading icon.
 */
export function haloLinkVariantDecoration(
  link: Pick<MarkdownLinkCustomization, "label">,
  icon:
    | { readonly iconUri?: string | undefined; readonly iconTintColor?: string | undefined }
    | undefined,
) {
  if (link.label !== undefined) {
    return { pill: LINK_PILL_STYLE };
  }
  if (icon?.iconUri) {
    return {
      inlineIcon: {
        iconUri: icon.iconUri,
        iconTintColor: icon.iconTintColor,
      },
    };
  }
  return {};
}
