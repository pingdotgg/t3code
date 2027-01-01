import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import { textDirection } from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

// apps/mobile's ARTIFACT_TEMPLATE_SYMBOL_BY_KIND.
const SYMBOL_BY_KIND: Record<CodexArtifactTemplate["artifactKind"], string> = {
  document: "doc.text",
  presentation: "chart.bar.xaxis",
  spreadsheet: "chart.bar.xaxis",
  site: "safari",
  "google-docs": "doc.text",
  "google-slides": "chart.bar.xaxis",
  "google-sheets": "chart.bar.xaxis",
  image: "camera",
  email: "text.bubble",
  slack: "text.bubble",
};

const CARD_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
  padding: 12,
  borderWidth: 1,
} as const;
const CARD_LAYOUT_RTL = { ...CARD_LAYOUT, flexDirection: "row-reverse" } as const;
const ICON_LAYOUT = {
  width: 40,
  height: 40,
  flexShrink: 0,
  alignItems: "center",
  justifyContent: "center",
  borderWidth: 1,
} as const;
const TEXT_LAYOUT = { flex: 1, minWidth: 0 } as const;

/** A template Codex saved. `onUse` is left out where there is no composer to fill. */
export function ArtifactTemplateCard(props: {
  readonly template: CodexArtifactTemplate;
  readonly onUse?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { artifactKind, displayName } = props.template;
  // The card mirrors for a right-to-left name, as apps/mobile's does.
  const rtl = textDirection(displayName) === "rtl";
  const textAlign = rtl ? "end" : undefined;
  return (
    <View
      layout={rtl ? CARD_LAYOUT_RTL : CARD_LAYOUT}
      style={{ background: theme.card, cornerRadius: 16, borderColor: theme.border }}
    >
      <View
        layout={ICON_LAYOUT}
        style={{ background: theme.subtle, cornerRadius: 12, borderColor: theme.border }}
      >
        <Icon name={SYMBOL_BY_KIND[artifactKind]} size={20} color={theme.muted} />
      </View>
      <View layout={TEXT_LAYOUT}>
        <Text
          fontSize={14}
          lineHeight={19}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          textAlign={textAlign}
        >
          {displayName}
        </Text>
        <Text fontSize={13} lineHeight={17} color={theme.muted} textAlign={textAlign}>
          {codexArtifactTemplatePresentationLabel(artifactKind, m)}
        </Text>
      </View>
      {props.onUse ? (
        <Button label={m(msg("Use template"))} tone="secondary" onPress={props.onUse} />
      ) : null}
    </View>
  );
}

/** The card without its button. One function for every row, so memoized markdown keeps its props. */
export const renderArtifactTemplate = (template: CodexArtifactTemplate) => (
  <ArtifactTemplateCard template={template} />
);
