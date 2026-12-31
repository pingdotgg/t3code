import { useAtomValue } from "@effect/atom-react";
import { appLinkIcon } from "@t3tools/client-runtime/app-links";
import { sameNameFileLinkLabels } from "@t3tools/client-runtime/file-link-labels";
import { assetEnvironment } from "../state/assets";
import { modelChipIcon } from "../lib/contextChipIconSource";
import { useMemo } from "react";
import {
  assistantCitationLabel,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { Image } from "react-native";
import type { LinkPillContent, MarkdownStyle } from "react-native-enriched-markdown";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { MessageResolver } from "../i18n/messages";
import { contextChipAccent, contextChipPresentation } from "../lib/composerChipPresentation";
import { CONTEXT_CHIP_ICON_SOURCES } from "../lib/contextChipIcons.generated";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { contextChipIconSource } from "../lib/contextChipIconSource";
import { markdownFileIconSource } from "../lib/markdownFileIcons";
import { markdownLinkIcon } from "../lib/markdownLinkIcons";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { resolveMarkdownFileIcon, resolveMarkdownLinkPresentation } from "../lib/markdownLinks";
import type {
  MarkdownLinkCustomization,
  SelectableMarkdownTextProps,
} from "./SelectableMarkdownText.types";
import {
  enrichedContextLinkPresentation,
  enrichedLinkVariantPattern,
  enrichedModelReference,
  enrichedSkillReference,
  enrichedThreadLinkPresentation,
} from "../lib/enrichedLinkPresentation";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";

function chipCustomization(
  chip: ReturnType<typeof enrichedContextLinkPresentation>,
): MarkdownLinkCustomization | undefined {
  if (!chip) return undefined;
  return {
    label: chip.label,
    icon: contextChipIconSource(chip.icon),
    chip: { accent: chip.accent, tintsIcon: chip.icon.kind === "chip" },
  };
}

export function enrichedContextLinkCustomization(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
  resolve?: MessageResolver,
  locale?: string,
) {
  return chipCustomization(enrichedContextLinkPresentation(href, records, resolve, locale));
}

export function enrichedThreadLinkCustomization(href: string) {
  return chipCustomization(enrichedThreadLinkPresentation(href));
}

export function withChipIcon(
  customization: MarkdownLinkCustomization | undefined,
  iconUri: string | undefined,
): MarkdownLinkCustomization | undefined {
  return iconUri && customization?.chip
    ? {
        ...customization,
        icon: { uri: iconUri },
        chip: { ...customization.chip, tintsIcon: false },
      }
    : customization;
}

function presentation(
  url: string,
  appIcon: string | undefined,
  fileLabel: string | undefined,
  props: Pick<
    SelectableMarkdownTextProps,
    "linkCustomization" | "skills" | "models" | "textStyle" | "localFileLinks"
  >,
): MarkdownLinkCustomization | undefined {
  const custom = props.linkCustomization?.(url);
  if (custom) return custom;
  const citation = parseAssistantCitationHref(url);
  if (citation)
    return {
      label: assistantCitationLabel(citation),
      icon: CONTEXT_CHIP_ICON_SOURCES["message-circle"],
      chip: { accent: contextChipPresentation("citation").accent, tintsIcon: true },
    };
  const context = enrichedContextLinkCustomization(url);
  if (context) return context;
  const skill = enrichedSkillReference(url, props.skills);
  if (skill)
    return {
      label: formatProviderSkillDisplayName(skill),
      icon: CONTEXT_CHIP_ICON_SOURCES.skill,
      chip: { accent: contextChipPresentation("skill").accent, tintsIcon: true },
    };
  const model = enrichedModelReference(url, props.models);
  if (model) {
    const icon = modelChipIcon(model);
    return {
      label: model.label,
      icon: icon.source,
      chip: {
        accent: icon.accent,
        tintsIcon: icon.tintsIcon,
      },
    };
  }
  const link = resolveMarkdownLinkPresentation(url);
  if (link.kind === "file" && props.localFileLinks !== false) {
    if (appLinkIcon(link.path)) {
      return {
        color: props.textStyle.fileTextColor,
        icon: appIcon ? { uri: appIcon } : CONTEXT_CHIP_ICON_SOURCES["app-window"],
        ...(appIcon ? {} : { iconTintColor: props.textStyle.fileTextColor }),
      };
    }
    return {
      label: fileLabel ?? link.label,
      icon: markdownFileIconSource(link.icon),
      chip: { accent: contextChipPresentation("mention").accent, tintsIcon: false },
    };
  }
  const icon = link.kind === "external" ? markdownLinkIcon(link.host) : null;
  return icon
    ? {
        color: props.textStyle.linkColor,
        icon: icon.source,
        ...(icon.tints ? { iconTintColor: props.textStyle.linkColor } : {}),
      }
    : undefined;
}

export function useEnrichedLinkVariants(
  urls: ReadonlyArray<string>,
  props: SelectableMarkdownTextProps,
  fileHrefs: ReadonlySet<string>,
) {
  const {
    linkCustomization,
    skills,
    models,
    textStyle,
    fileEmbedLabel,
    localFileLinks = true,
    messageLinkUrls,
    windowsDrivePaths,
  } = props;
  const cwd = props.appLinkContext?.cwd;
  const appIcons = useAtomValue(
    assetEnvironment.appLinkIcons(localFileLinks ? props.appLinkContext : undefined, urls),
  );
  const theme = useUniwindTheme();
  const { fontFamilies } = useAppearancePreferences();
  const fileLabels = useMemo(
    () =>
      sameNameFileLinkLabels(
        [
          // Embedded media shows as its own label, not as a file chip.
          ...urls.filter((url) => !fileHrefs.has(url)),
          ...(messageLinkUrls ? messageLinkUrls.split("\n") : []),
        ],
        { cwd, windowsDrivePaths },
      ),
    [urls, fileHrefs, messageLinkUrls, cwd, windowsDrivePaths],
  );
  const links = useMemo(() => {
    const byUrl = new Map<string, MarkdownLinkCustomization>();
    for (const url of urls) {
      if (byUrl.has(url)) continue;
      const label = fileHrefs.has(url) ? fileEmbedLabel?.(url, false) : null;
      const link = label ? resolveMarkdownLinkPresentation(url) : null;
      const value = label
        ? {
            label,
            color: textStyle.fileTextColor,
            icon: markdownFileIconSource(
              link?.kind === "file" ? link.icon : resolveMarkdownFileIcon(label),
            ),
          }
        : presentation(url, appIcons.get(url), fileLabels.get(url), {
            linkCustomization,
            skills,
            models,
            textStyle,
            localFileLinks,
          });
      if (value) byUrl.set(url, value);
    }
    return byUrl;
  }, [
    urls,
    appIcons,
    fileLabels,
    linkCustomization,
    skills,
    models,
    textStyle,
    fileHrefs,
    fileEmbedLabel,
    localFileLinks,
  ]);
  const chipForegrounds = useMemo(
    () =>
      new Map(
        [...links].map(([url, link]) => [
          url,
          link.chip
            ? (contextChipAccent(link.chip.accent, theme, textStyle.color) ?? textStyle.color)
            : undefined,
        ]),
      ),
    [links, textStyle, theme],
  );
  const icons = useMemo(
    () =>
      new Map(
        [...links].map(([url, link]) => [
          url,
          {
            iconUri: link.icon ? Image.resolveAssetSource(link.icon)?.uri : undefined,
            iconTintColor: link.chip?.tintsIcon ? chipForegrounds.get(url) : link.iconTintColor,
          },
        ]),
      ),
    [chipForegrounds, links],
  );
  // A link that shows its own text wraps with its icon in front; a pill is one unbreakable box,
  // so only links that swap in a short label become pills.
  const linkVariants = useMemo<MarkdownStyle["linkVariants"]>(
    () =>
      Object.fromEntries(
        [...links].map(([url, link]) => {
          const chipForeground = chipForegrounds.get(url);
          const icon = icons.get(url);
          const inlineIconUri = link.label === undefined && icon?.iconUri;
          return [
            enrichedLinkVariantPattern(url),
            {
              ...(inlineIconUri
                ? { inlineIcon: { iconUri: inlineIconUri, iconTintColor: icon.iconTintColor } }
                : {
                    pill: {
                      borderColor: "transparent",
                      borderWidth: 0,
                      borderRadius: 6,
                      paddingHorizontal: 5,
                      paddingVertical: 2,
                    },
                  }),
              fontFamily: chipForeground ? fontFamilies.medium : textStyle.fontFamily,
              color: chipForeground ?? link.color ?? textStyle.fileTextColor,
              underline: false,
              backgroundColor: "transparent",
            },
          ];
        }),
      ),
    [chipForegrounds, fontFamilies, icons, links, textStyle],
  );
  const linkPillContent = useMemo<Record<string, LinkPillContent>>(
    () =>
      Object.fromEntries(
        [...links].map(([url, link]) => [url, { label: link.label, ...icons.get(url) }]),
      ),
    [icons, links],
  );
  return { linkVariants, linkPillContent };
}
