import {
  Button,
  HStack,
  Image,
  Label,
  Menu as SwiftUIMenu,
  Section,
  Text,
  Toggle,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  accessibilityLabel as accessibilityLabelModifier,
  buttonBorderShape,
  buttonStyle,
  controlSize,
  disabled,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  menuIndicator,
  menuStyle,
  padding,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import type { MenuAction } from "@react-native-menu/menu";
import type { ComponentProps, ReactNode } from "react";
import { Pressable, useWindowDimensions } from "react-native";

import { Chip } from "../../../components/ui/Chip";
import { Menu } from "../../../components/ui/Menu";
import type { MenuProps } from "../../../components/ui/Menu.types";
import { NativeThemeHost } from "../../../components/ui/NativeThemeHost";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../../native/native-glass";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../../settings/appearance/useScaledTextRole";

type SwiftUISystemImage = ComponentProps<typeof Button>["systemImage"];

function renderActions(
  actions: ReadonlyArray<MenuAction>,
  onSelect: (id: string) => void,
  prefix = "",
): ReactNode {
  return actions.map((action, index) => {
    if (action.attributes?.hidden) return null;
    const key = `${prefix}${action.id ?? action.title}-${index}`;
    const symbol = action.image as SwiftUISystemImage;

    if (action.subactions?.length) {
      const children = renderActions(action.subactions, onSelect, `${key}-`);
      return action.displayInline ? (
        <Section key={key} title={action.title || undefined}>
          {children}
        </Section>
      ) : (
        <SwiftUIMenu key={key} label={action.title} systemImage={symbol}>
          {children}
        </SwiftUIMenu>
      );
    }

    const modifiers = action.attributes?.disabled ? [disabled(true)] : undefined;
    const handleSelect = () => {
      if (action.id !== undefined) onSelect(action.id);
    };
    const imageColor = typeof action.imageColor === "string" ? action.imageColor : undefined;
    const hasCustomContent = Boolean(action.subtitle || (symbol && imageColor));
    const customContent = hasCustomContent ? (
      symbol && imageColor ? (
        <Label
          title={action.subtitle ? undefined : action.title}
          icon={<Image systemName={symbol} color={imageColor} />}
        >
          {action.subtitle ? (
            <>
              <Text>{action.title}</Text>
              <Text>{action.subtitle}</Text>
            </>
          ) : undefined}
        </Label>
      ) : (
        <>
          <Text>{action.title}</Text>
          <Text>{action.subtitle}</Text>
        </>
      )
    ) : undefined;

    if (action.state === "on") {
      return (
        <Toggle
          key={key}
          isOn
          label={customContent ? undefined : action.title}
          systemImage={customContent ? undefined : symbol}
          onIsOnChange={handleSelect}
          modifiers={modifiers}
        >
          {customContent}
        </Toggle>
      );
    }

    return (
      <Button
        key={key}
        role={action.attributes?.destructive ? "destructive" : undefined}
        label={customContent ? undefined : action.title}
        systemImage={customContent ? undefined : symbol}
        onPress={handleSelect}
        modifiers={modifiers}
      >
        {customContent}
      </Button>
    );
  });
}

export function ListFilterMenu(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly active?: boolean;
  readonly icon?: boolean;
  readonly actions: MenuProps["actions"];
  readonly onSelect: (id: string) => void;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const { colors } = useControlTheme();
  const typography = useScaledTextRole("footnote");
  const { fontScale } = useWindowDimensions();

  if (NATIVE_LIQUID_GLASS_SUPPORTED) {
    const textColor = props.active
      ? colors["--color-primary-foreground"]
      : colors["--color-foreground-muted"];
    const iconColor = props.active
      ? colors["--color-primary-foreground"]
      : colors["--color-icon-muted"];

    return (
      <NativeThemeHost matchContents>
        <SwiftUIMenu
          label={
            <HStack spacing={6} modifiers={[padding({ vertical: 2 })]}>
              {props.icon ? (
                <Image systemName="line.3.horizontal.decrease" size={14} color={iconColor} />
              ) : null}
              <Text
                modifiers={[
                  font({ size: typography.fontSize * fontScale, weight: "medium" }),
                  foregroundStyle(textColor),
                  lineLimit(1),
                  frame({ maxWidth: 180 }),
                ]}
              >
                {props.label}
              </Text>
              {props.icon ? null : <Image systemName="chevron.down" size={11} color={iconColor} />}
            </HStack>
          }
          modifiers={[
            menuStyle("button"),
            menuIndicator("hidden"),
            buttonStyle(props.active ? "glassProminent" : "glass"),
            buttonBorderShape("capsule"),
            controlSize("small"),
            ...(props.active
              ? [tint(colors["--color-primary"]), accessibilityAddTraits(["isSelected"])]
              : []),
            accessibilityLabelModifier(props.accessibilityLabel),
          ]}
        >
          {renderActions(props.actions, props.onSelect)}
        </SwiftUIMenu>
      </NativeThemeHost>
    );
  }

  return (
    <Menu
      title={props.accessibilityLabel}
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityState={{ selected: Boolean(props.active) }}
        hitSlop={6}
      >
        <Chip
          label={props.label}
          selected={props.active}
          icon={props.icon ? "line.3.horizontal.decrease" : undefined}
          trailingIcon={props.icon ? undefined : "chevron.down"}
          glass
          colorScheme={themeAppearance}
        />
      </Pressable>
    </Menu>
  );
}
