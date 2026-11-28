import type { ModelSelection, ProviderDriverKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
  isReasoningSelect,
} from "@t3tools/client-runtime/model-traits";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { View } from "react-native";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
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
  readonly onPress: () => void;
  readonly onPressReasoning: (optionId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const reasoning = descriptors.find(isReasoningSelect);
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
  const modelSummary = reasoning
    ? buildTraitsTriggerDisplay(
        {
          descriptors: descriptors.filter((descriptor) => descriptor.id !== reasoning.id),
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : summary;
  const reasoningLabel = reasoning
    ? promptTraits.ultrathinkPromptControlled &&
      reasoning.id === promptTraits.primarySelectDescriptor?.id
      ? "Ultrathink"
      : getProviderOptionCurrentLabel(reasoning, props.selection, props.reportedSelection)
    : "";
  return (
    <View className="min-w-0 shrink flex-row items-center">
      <View className="min-w-0 shrink">
        <ComposerInlineControl
          accessibilityLabel={[
            gt("Model and reasoning settings"),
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
                {modelSummary ? ` · ${modelSummary}` : ""}
              </Text>
            ) : modelSummary ? (
              <Text
                className={
                  props.size === "large"
                    ? "text-sm text-foreground-muted"
                    : "text-xs text-foreground-muted"
                }
                numberOfLines={1}
              >
                {modelSummary}
              </Text>
            ) : undefined
          }
          maxWidth="100%"
          onPress={props.onPress}
        />
      </View>
      {reasoning ? (
        <ComposerInlineControl
          size={props.size}
          disabled={props.disabled}
          icon="gauge.with.dots.needle.67percent"
          iconOnly={props.iconOnly}
          label={reasoningLabel || reasoning.label}
          accessibilityLabel={[reasoning.label, reasoningLabel].filter(Boolean).join(", ")}
          onPress={() => props.onPressReasoning(reasoning.id)}
        />
      ) : null}
    </View>
  );
}
