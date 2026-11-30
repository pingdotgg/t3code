import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import type { ModelOption } from "../../lib/modelOptions";

export type ModelRowProps = {
  readonly option: ModelOption;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly isFavorite: boolean;
  readonly favoritesLoaded: boolean;
  readonly onToggleFavorite: () => void;
  readonly onToggleHidden?: () => void;
  readonly hiddenUpdatePending?: boolean;
  readonly showProvider?: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
};

export type ChoiceRowProps = {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly isLast: boolean;
};

type RowSelectionProps = {
  readonly leadingSelection?: ReactNode;
  readonly trailingSelection?: ReactNode;
  readonly minimumHeight?: number;
};

export function ModelRowContent(
  props: ModelRowProps &
    RowSelectionProps & {
      readonly labelNumberOfLines: number;
      readonly selectedClassName?: string;
      readonly surfaceClassName?: string;
    },
) {
  const gt = useGT();
  // Custom models often share a long path, so cut its middle and keep the model name visible.
  // Android only middle-ellipsizes a single line.
  const isPath = props.option.label.includes("/");
  const badge = props.option.providerBadge;
  const providerNameLabel = props.showProvider && badge?.showBadge ? badge.displayName : null;
  const subtitle = [providerNameLabel, props.option.subtitle].filter(Boolean).join(" · ");
  const surfaceClassName = props.surfaceClassName ?? "border-grouped-card";
  return (
    <View
      style={props.minimumHeight === undefined ? undefined : { minHeight: props.minimumHeight }}
      className={cn(
        "mx-4 min-h-[44px] flex-row items-center gap-2 bg-grouped-card px-4 android:min-h-[48px]",
        props.selectedClassName,
        props.isFirst && "rounded-t-2xl",
        props.isLast ? "rounded-b-2xl" : "border-b border-border-subtle",
      )}
    >
      <Pressable
        accessibilityLabel={[
          props.option.label,
          props.showProvider ? props.option.providerLabel : null,
          props.option.subtitle,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityRole="radio"
        accessibilityState={{
          checked: props.selected,
          disabled: props.option.isUnavailable === true || props.option.isHidden === true,
        }}
        className="min-h-[44px] min-w-0 flex-1 flex-row items-center gap-2.5 active:opacity-70 android:min-h-[48px]"
        disabled={props.option.isUnavailable || props.option.isHidden}
        onPress={props.onPress}
      >
        {props.leadingSelection}
        {props.showProvider ? (
          <View className="shrink-0">
            {badge?.showBadge ? (
              <ProviderInstanceIcon
                iconUrl={props.option.providerIconUrl}
                provider={props.option.providerDriver}
                displayName={badge.displayName}
                accentColor={badge.accentColor}
                showBadge
                surfaceClassName={surfaceClassName}
                size={16}
              />
            ) : (
              <ProviderIcon
                iconUrl={props.option.providerIconUrl}
                provider={props.option.providerDriver}
                size={16}
              />
            )}
          </View>
        ) : null}
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-2">
            <Text
              className="min-w-0 shrink text-base font-t3-medium text-foreground"
              numberOfLines={isPath ? 1 : props.labelNumberOfLines}
              ellipsizeMode={isPath ? "middle" : "tail"}
            >
              {props.option.label}
            </Text>
            {props.option.isDefault ? (
              <View className="rounded-md bg-subtle-strong px-1.5 py-0.5">
                <Text className="text-3xs font-t3-bold text-foreground-muted">
                  {gt("Default", { $context: "badge on the default model" })}
                </Text>
              </View>
            ) : null}
            {props.option.isLegacy ? (
              <View className="rounded-md bg-subtle px-1.5 py-0.5">
                <Text className="text-3xs font-t3-bold text-foreground-muted">
                  {gt("Legacy", { $context: "badge on an older model" })}
                </Text>
              </View>
            ) : null}
            {props.option.isHidden ? (
              <Text className="text-xs text-foreground-muted">
                {gt("Hidden", { $context: "model is hidden from the picker" })}
              </Text>
            ) : null}
            {props.option.isUnavailable ? (
              <Text className="text-xs text-foreground">
                {gt("Unavailable", { $context: "model cannot be used" })}
              </Text>
            ) : null}
          </View>
          {subtitle ? (
            <Text
              className="text-xs text-foreground-muted"
              numberOfLines={props.labelNumberOfLines}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        {props.trailingSelection}
      </Pressable>
      {props.onToggleHidden ? (
        <Pressable
          accessibilityLabel={
            props.option.isHidden
              ? gt("Show model: {provider}, {model}", {
                  provider: props.option.providerLabel,
                  model: props.option.label,
                })
              : gt("Hide model: {provider}, {model}", {
                  provider: props.option.providerLabel,
                  model: props.option.label,
                })
          }
          accessibilityRole="button"
          accessibilityState={{ disabled: props.hiddenUpdatePending === true }}
          className="min-h-[44px] min-w-[44px] items-center justify-center android:min-h-[48px] android:min-w-[48px]"
          disabled={props.hiddenUpdatePending}
          onPress={props.onToggleHidden}
        >
          <SymbolView
            name={props.option.isHidden ? "eye.slash" : "eye"}
            size={18}
            tintColorClassName={props.option.isHidden ? "accent-icon-subtle" : "accent-icon"}
            type="monochrome"
          />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityLabel={
          props.isFavorite
            ? gt("Remove from favorites: {provider}, {model}", {
                provider: props.option.providerLabel,
                model: props.option.label,
              })
            : gt("Add to favorites: {provider}, {model}", {
                provider: props.option.providerLabel,
                model: props.option.label,
              })
        }
        accessibilityRole="button"
        accessibilityState={{ disabled: !props.favoritesLoaded, selected: props.isFavorite }}
        className="min-h-[44px] min-w-[44px] items-center justify-center android:min-h-[48px] android:min-w-[48px]"
        disabled={!props.favoritesLoaded}
        onPress={props.onToggleFavorite}
      >
        <SymbolView
          name={props.isFavorite ? "star.fill" : "star"}
          size={18}
          tintColorClassName={props.isFavorite ? "accent-icon" : "accent-icon-subtle"}
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}

export function ChoiceRowContent(props: ChoiceRowProps & RowSelectionProps) {
  return (
    <Pressable
      accessibilityLabel={props.description ? `${props.label}. ${props.description}` : props.label}
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={props.minimumHeight === undefined ? undefined : { minHeight: props.minimumHeight }}
      className={cn(
        "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-3 active:bg-subtle",
        !props.isLast && "border-b border-border-subtle",
      )}
    >
      {props.leadingSelection}
      <View className={cn("min-w-0 flex-1 gap-0.5", props.disabled && "opacity-50")}>
        <Text className="text-base font-t3-medium text-foreground">{props.label}</Text>
        {props.description ? (
          <Text className="text-sm leading-5 text-foreground-muted">{props.description}</Text>
        ) : null}
      </View>
      {props.trailingSelection}
    </Pressable>
  );
}
