import type { ModelSelection, ProviderDriverKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import { View } from "react-native";
import type { ModelOption } from "../lib/modelOptions";
import {
  resolveProviderOptionDescriptors,
  type ResolvedReasoningEffort,
} from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
import { Menu } from "./ui/Menu";
import { ComposerInlineControl } from "./ComposerToolbar";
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
  readonly hideSummary?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const showSummary = !props.hideSummary && props.provider !== undefined;
  const descriptors = showSummary
    ? resolveProviderOptionDescriptors({
        capabilities: props.modelOption?.capabilities,
        selections: props.selection?.options,
      })
    : [];
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = showSummary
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
  const label = props.modelOption?.label ?? props.selection?.model ?? gt`Choose model`;
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const shortLabel = props.modelOption?.shortName ?? label;
  return (
    <ComposerInlineControl
      accessibilityLabel={[
        props.hideSummary ? gt`Model` : gt`Model and reasoning settings`,
        label,
        badge?.showBadge ? badge.displayName : null,
        summary,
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
      label={providerNameLabel ?? shortLabel}
      labelEllipsizeMode={providerNameLabel ? "middle" : undefined}
      iconOnly={props.iconOnly}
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
    />
  );
}

export function ComposerEffortControl(props: {
  readonly effort: ResolvedReasoningEffort;
  readonly size?: "regular" | "large";
  readonly disabled?: boolean;
  readonly onSelect: (choiceId: string) => void;
}) {
  const accessibilityLabel =
    props.effort.label === props.effort.descriptor.label
      ? props.effort.label
      : `${props.effort.descriptor.label}, ${props.effort.label}`;
  const trigger = (
    <ComposerInlineControl
      accessibilityLabel={accessibilityLabel}
      size={props.size}
      disabled={props.disabled}
      emphasized
      label={props.effort.label}
      maxWidth={props.size === "large" ? 180 : 140}
    />
  );
  if (props.disabled) {
    return trigger;
  }
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      className="rounded-xl active:bg-subtle"
      title={props.effort.descriptor.label}
      actions={props.effort.choices.map((choice) => ({
        id: choice.id,
        title: choice.label,
        ...(choice.description ? { subtitle: choice.description } : {}),
        state: choice.id === props.effort.currentValue ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <View pointerEvents="none">{trigger}</View>
    </Menu>
  );
}
