import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import { splitModelVersion } from "@t3tools/client-runtime/provider-clients";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
import { COMPOSER_LABEL_MAX_FONT_SCALE, ComposerInlineControl } from "./ComposerToolbar";
import { SymbolView } from "./ui/AppSymbol";
import { ProviderIcon, ProviderInstanceIcon, providerInstanceNameLabel } from "./ProviderIcon";

export function ComposerModelControl(props: {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly provider: ProviderDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
  readonly surfaceColor: string;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly iconOnly?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const traits = props.provider
    ? buildTraitsTriggerDisplay(
        {
          descriptors,
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      )
    : null;
  const badge = props.modelOption?.providerBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt`Choose model`;
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const model = splitModelVersion(props.modelOption?.shortName ?? label);
  const detail = [providerNameLabel, traits?.labelBesideIcons].filter(Boolean).join(" · ");
  const traitIconSize = props.size === "large" ? 14 : 12;
  return (
    <ComposerInlineControl
      accessibilityLabel={[
        gt`Model and reasoning settings`,
        label,
        badge?.showBadge ? badge.displayName : null,
        traits?.label,
      ]
        .filter(Boolean)
        .join(", ")}
      size={props.size}
      disabled={props.disabled}
      emphasized
      renderIcon={(size) =>
        badge?.showBadge ? (
          <ProviderInstanceIcon
            iconUrl={props.modelOption?.providerIconUrl}
            provider={props.modelOption?.providerDriver}
            displayName={badge.displayName}
            accentColor={badge.accentColor}
            badgeText={badge.initials}
            showBadge
            surfaceColor={props.surfaceColor}
            size={size}
          />
        ) : (
          <ProviderIcon
            iconUrl={props.modelOption?.providerIconUrl}
            provider={props.modelOption?.providerDriver}
            size={size}
          />
        )
      }
      label={model.name}
      raisedText={model.version}
      iconOnly={props.iconOnly}
      keepsLabelWhole
      suffix={
        detail ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            maxFontSizeMultiplier={COMPOSER_LABEL_MAX_FONT_SCALE}
            numberOfLines={1}
          >
            {detail}
          </Text>
        ) : undefined
      }
      trailing={
        traits?.speedIcon || traits?.ultracode ? (
          <View className="shrink-0 flex-row items-center gap-1.5">
            {traits.speedIcon ? (
              <SymbolView
                name="bolt.fill"
                size={traitIconSize}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
            ) : null}
            {traits.speedIcon === "ultrafast" ? (
              <View className="-ml-2.5">
                <SymbolView
                  name="bolt"
                  size={traitIconSize}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
              </View>
            ) : null}
            {traits.ultracode ? (
              <SymbolView
                name="flowchart"
                size={traitIconSize}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
            ) : null}
          </View>
        ) : undefined
      }
      maxWidth="100%"
      onPress={props.onPress}
    />
  );
}
