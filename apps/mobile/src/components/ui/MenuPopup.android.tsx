import { NativeThemeHost } from "./NativeThemeHost.android";
import {
  Box,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  HorizontalDivider,
  IconButton,
  RNHostView,
  Row,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  defaultMinSize,
  padding,
  semantics,
  size,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { Fragment, type ReactNode } from "react";
import { Pressable } from "react-native";
import { resolveScaledTextRole } from "../../lib/appearancePreferences";

import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import type { MenuPopupProps } from "./MenuPopup";
import type { PopupMenuAction } from "./menuActionItems";
import { isAppSymbolName, SymbolView, type AppSymbolName } from "./AppSymbol.android";

// The Compose glyph host consumes touches; run the action here and keep accessibility on the row.
function MenuIcon(props: {
  readonly name: AppSymbolName;
  readonly color?: MenuAction["imageColor"];
  readonly onPress: () => void;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
}) {
  const { iconSize } = useAndroidControlSizing();
  return (
    <RNHostView matchContents modifiers={[size(iconSize, iconSize)]}>
      <Pressable
        accessible={false}
        focusable={false}
        disabled={props.disabled}
        onPress={props.onPress}
        style={{ width: iconSize, height: iconSize }}
        importantForAccessibility="no-hide-descendants"
      >
        <SymbolView
          name={props.name}
          size={iconSize}
          type="monochrome"
          {...(typeof props.color === "string" && !props.disabled
            ? { tintColor: props.color }
            : {
                tintColorClassName: props.disabled
                  ? "accent-icon-subtle"
                  : props.destructive
                    ? "accent-danger-foreground"
                    : "accent-foreground",
              })}
        />
      </Pressable>
    </RNHostView>
  );
}

// Material 3 expressive corner radius for popup menus.
const MENU_CORNER_RADIUS = 12;

function visibleSubactions(action: PopupMenuAction): PopupMenuAction[] {
  return (action.subactions ?? []).filter((item) => !item.attributes?.hidden);
}

export function MenuPopupItems(
  props: Pick<MenuPopupProps, "menuWidth" | "actions" | "title" | "parent" | "onPress" | "onBack">,
) {
  const gt = useGT();
  const { appearance, fontFamilies, themeVariables: colors } = useAppearancePreferences();
  const { scale, iconSize, menuItemHeight } = useAndroidControlSizing();
  const body = {
    ...resolveScaledTextRole("body", appearance.baseFontSize),
    fontFamily: fontFamilies.regular,
  };
  const caption = {
    ...resolveScaledTextRole("caption", appearance.baseFontSize),
    fontFamily: fontFamilies.regular,
  };
  const foreground = colors["--color-foreground"];
  const muted = colors["--color-foreground-muted"];
  // A fixed native item height clips wrapped labels; a minimum lets each row grow.
  const itemModifiers = [width(props.menuWidth), defaultMinSize({ minHeight: menuItemHeight })];
  function renderRow(action: PopupMenuAction, index: number, compact = false) {
    const key = action.id ?? `${index}-${action.title}`;
    const titleOverflow =
      compact || action.title.includes("…")
        ? { maxLines: 1, overflow: "ellipsis" as const }
        : undefined;
    const subtitleOverflow = compact ? { maxLines: 1, overflow: "ellipsis" as const } : undefined;
    return (
      <DropdownMenuItem
        key={key}
        enabled={!action.attributes?.disabled}
        modifiers={
          action.state === "on"
            ? [
                ...itemModifiers,
                semantics({
                  contentDescription: gt`${{ label: [action.title, action.subtitle].filter(Boolean).join(", ") }}, selected`,
                }),
              ]
            : itemModifiers
        }
        onClick={() => props.onPress(action)}
      >
        {action.image && isAppSymbolName(action.image) ? (
          <DropdownMenuItem.LeadingIcon>
            <MenuIcon
              name={action.image}
              color={action.imageColor}
              onPress={() => props.onPress(action)}
              destructive={action.attributes?.destructive}
              disabled={action.attributes?.disabled}
            />
          </DropdownMenuItem.LeadingIcon>
        ) : null}
        <DropdownMenuItem.Text>
          <Column>
            <Text
              {...titleOverflow}
              style={{ typography: "bodyLarge", ...body }}
              color={
                action.attributes?.disabled
                  ? muted
                  : action.attributes?.destructive
                    ? colors["--color-danger-foreground"]
                    : foreground
              }
            >
              {action.title}
            </Text>
            {action.subtitle ? (
              <Text
                {...subtitleOverflow}
                color={muted}
                style={{ typography: "bodySmall", ...caption }}
              >
                {action.subtitle}
              </Text>
            ) : null}
          </Column>
        </DropdownMenuItem.Text>
        {(action.subactions?.length ?? 0) > 0 ? (
          <DropdownMenuItem.TrailingIcon>
            <MenuIcon
              name="chevron.right"
              onPress={() => props.onPress(action)}
              disabled={action.attributes?.disabled}
            />
          </DropdownMenuItem.TrailingIcon>
        ) : action.state === "on" ? (
          <DropdownMenuItem.TrailingIcon>
            <MenuIcon
              name="checkmark"
              onPress={() => props.onPress(action)}
              disabled={action.attributes?.disabled}
            />
          </DropdownMenuItem.TrailingIcon>
        ) : compact ? (
          <DropdownMenuItem.TrailingIcon>
            <Box modifiers={[size(iconSize, iconSize)]} />
          </DropdownMenuItem.TrailingIcon>
        ) : null}
      </DropdownMenuItem>
    );
  }

  function renderQuickActionStrip(items: readonly PopupMenuAction[], key: string) {
    const buttonSize = Math.min(
      menuItemHeight,
      Math.max(36 * scale, Math.floor((props.menuWidth - 8 * scale) / items.length)),
    );
    return (
      <Row
        key={key}
        horizontalArrangement="spaceEvenly"
        verticalAlignment="center"
        modifiers={[width(props.menuWidth), padding(4 * scale, 2 * scale, 4 * scale, 2 * scale)]}
      >
        {items.map((item, itemIndex) => (
          <IconButton
            key={item.id ?? `${key}-${itemIndex}-${item.title}`}
            enabled={!item.attributes?.disabled}
            onClick={() => props.onPress(item)}
            modifiers={[
              size(buttonSize, buttonSize),
              semantics({ contentDescription: item.title }),
            ]}
          >
            {item.image && isAppSymbolName(item.image) ? (
              <MenuIcon
                name={item.image}
                color={item.imageColor}
                onPress={() => props.onPress(item)}
                destructive={item.attributes?.destructive}
                disabled={item.attributes?.disabled}
              />
            ) : null}
          </IconButton>
        ))}
      </Row>
    );
  }

  type RenderedBlock = {
    readonly key: string;
    readonly isInlineSection: boolean;
    readonly content: ReactNode;
  };
  const blocks: RenderedBlock[] = [];
  for (let index = 0; index < props.actions.length; index += 1) {
    const action = props.actions[index]!;
    if (action.attributes?.hidden) continue;
    const key = action.id ?? `${index}-${action.title}`;
    if (action.compactSection && action.subactions) {
      const visible = visibleSubactions(action);
      if (visible.length === 0) continue;
      blocks.push({
        key,
        isInlineSection: false,
        content: (
          <Fragment key={key}>
            <Text
              color={muted}
              style={{ typography: "bodySmall", ...caption, fontFamily: fontFamilies.semibold }}
              modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 0)]}
            >
              {action.title}
            </Text>
            {visible.map((item, itemIndex) => renderRow(item, itemIndex, true))}
          </Fragment>
        ),
      });
      continue;
    }
    if (action.displayInline && action.subactions) {
      const visible = visibleSubactions(action);
      if (visible.length === 0) continue;
      if (action.preferredElementSize === "small") {
        blocks.push({
          key,
          isInlineSection: true,
          content: renderQuickActionStrip(visible, key),
        });
      } else {
        blocks.push({
          key,
          isInlineSection: true,
          content: (
            <Fragment key={key}>
              {action.title ? (
                <Text
                  color={muted}
                  style={{ typography: "bodySmall", ...caption, fontFamily: fontFamilies.semibold }}
                  modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 2 * scale)]}
                >
                  {action.title}
                </Text>
              ) : null}
              {visible.map((item, itemIndex) => renderRow(item, itemIndex))}
            </Fragment>
          ),
        });
      }
      continue;
    }
    blocks.push({
      key,
      isInlineSection: false,
      content: renderRow(action, index),
    });
  }

  return (
    <>
      {props.parent ? (
        <>
          <DropdownMenuItem
            onClick={props.onBack}
            modifiers={[...itemModifiers, semantics({ contentDescription: gt`Navigate up` })]}
          >
            <DropdownMenuItem.LeadingIcon>
              <MenuIcon name="arrow.left" onPress={props.onBack} />
            </DropdownMenuItem.LeadingIcon>
            <DropdownMenuItem.Text>
              <Column>
                <Text color={foreground} style={{ typography: "bodyLarge", ...body }}>
                  {props.parent.title}
                </Text>
                {props.parent.subtitle ? (
                  <Text color={muted} style={{ typography: "bodySmall", ...caption }}>
                    {props.parent.subtitle}
                  </Text>
                ) : null}
              </Column>
            </DropdownMenuItem.Text>
          </DropdownMenuItem>
          {blocks.length > 0 ? (
            <HorizontalDivider
              thickness={1}
              color={colors["--color-border-subtle"]}
              modifiers={[width(props.menuWidth), padding(0, 4 * scale, 0, 4 * scale)]}
            />
          ) : null}
        </>
      ) : props.title ? (
        <Text
          color={muted}
          style={{ typography: "bodySmall", ...caption }}
          modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 8 * scale)]}
        >
          {props.title}
        </Text>
      ) : null}
      {blocks.map((block, blockIndex) => {
        const previous = blockIndex > 0 ? blocks[blockIndex - 1] : undefined;
        const showDivider =
          previous !== undefined && (previous.isInlineSection || block.isInlineSection);
        return (
          <Fragment key={block.key}>
            {showDivider ? (
              <HorizontalDivider
                thickness={1}
                color={colors["--color-border-subtle"]}
                modifiers={[width(props.menuWidth), padding(0, 4 * scale, 0, 4 * scale)]}
              />
            ) : null}
            {block.content}
          </Fragment>
        );
      })}
    </>
  );
}

export function MenuPopup(props: MenuPopupProps) {
  const { themeVariables: colors } = useAppearancePreferences();
  const { scale } = useAndroidControlSizing();
  const items = <MenuPopupItems {...props} />;
  if (props.inline) {
    return (
      <NativeThemeHost
        ignoreSafeAreaKeyboardInsets
        matchContents
        style={{ width: props.menuWidth }}
      >
        <Column>{items}</Column>
      </NativeThemeHost>
    );
  }
  return (
    <NativeThemeHost
      ignoreSafeAreaKeyboardInsets
      style={{
        position: "absolute",
        left: props.anchor.x,
        top: props.anchor.y,
        width: props.anchor.width,
        height: props.anchor.height,
      }}
    >
      <DropdownMenu
        expanded
        onDismissRequest={props.onClose}
        color={colors["--color-card-alt"]}
        cornerRadius={MENU_CORNER_RADIUS * scale}
        shadowElevation={8}
      >
        <DropdownMenu.Trigger>
          <Box modifiers={[size(props.anchor.width, props.anchor.height)]} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Items>{items}</DropdownMenu.Items>
      </DropdownMenu>
    </NativeThemeHost>
  );
}
