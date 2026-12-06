import type { ModelSelection, ProviderDriverKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
import { ComposerInlineControl } from "./ComposerToolbar";
import { modelAccentColor, readableModelAccent } from "../features/threads/model-preset-switcher";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { ProviderInstanceIcon, providerInstanceNameLabel } from "./ProviderIcon";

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
  readonly onLongPress?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = props.provider
    ? buildTraitsTriggerDisplay(
        {
          descriptors,
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : "";
  const badge = props.modelOption?.providerBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt("Choose model");
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const shortLabel = props.modelOption?.shortName ?? label;
  const model = props.selection?.model ?? "";
  const driver = props.modelOption?.providerDriver ?? props.provider;
  // The chip wears its model's logo and color, as the model slider does.
  const theme = useUniwindTheme();
  const modelColor = props.selection
    ? modelAccentColor(model, driver, badge?.accentColor)
    : undefined;
  const accentColor = modelColor === undefined ? undefined : readableModelAccent(modelColor, theme);
  return (
    <ComposerInlineControl
      accessibilityLabel={[
        gt("Model and reasoning settings"),
        label,
        badge?.showBadge ? badge.displayName : null,
        summary,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={
        props.onLongPress ? gt("Touch and hold to open the full model library") : undefined
      }
      longPressAccessibilityLabel={props.onLongPress ? gt("All models") : undefined}
      size={props.size}
      disabled={props.disabled}
      emphasized
      renderIcon={
        badge?.showBadge
          ? (size) => (
              <ProviderInstanceIcon
                iconUrl={props.modelOption?.providerIconUrl}
                provider={props.modelOption?.providerDriver}
                displayName={badge.displayName}
                accentColor={badge.accentColor}
                showBadge
                surfaceColor={props.surfaceColor}
                size={size}
              />
            )
          : props.selection
            ? (size) => (
                <ModelBrandIcon
                  model={model}
                  driver={driver}
                  iconUrl={props.modelOption?.providerIconUrl}
                  size={size}
                />
              )
            : undefined
      }
      label={providerNameLabel ?? shortLabel}
      {...(accentColor && !providerNameLabel ? { labelColor: accentColor } : {})}
      labelEllipsizeMode={providerNameLabel ? "middle" : undefined}
      iconOnly={props.iconOnly}
      showChevron={props.iconOnly}
      suffixWidth={providerNameLabel ? 96 : undefined}
      suffix={
        providerNameLabel ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {shortLabel}
            {summary ? ` · ${summary}` : ""}
          </Text>
        ) : summary ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {summary}
          </Text>
        ) : undefined
      }
      maxWidth="100%"
      onPress={props.onPress}
      onLongPress={props.onLongPress}
    />
  );
}
