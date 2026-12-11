import {
  Column,
  HorizontalDivider,
  ModalBottomSheet,
  Row,
  Shape,
  Surface,
  Text,
  type ModalBottomSheetRef,
} from "@expo/ui/jetpack-compose";
import { fillMaxWidth, padding, verticalScroll, weight } from "@expo/ui/jetpack-compose/modifiers";
import type { MenuAction, MenuComponentProps } from "@react-native-menu/menu";
import * as Haptics from "expo-haptics";
import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { isAppSymbolName } from "../../components/ui/AppSymbol.android";
import { MenuIcon, MenuPopupItems } from "../../components/ui/MenuPopup.android";
import { NativeThemeHost } from "../../components/ui/NativeThemeHost.android";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { resolveScaledTextRole } from "../../lib/appearancePreferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { groupThreadListV2RowSheetActions } from "./threadListV2";
import type { ThreadRowMenuProps } from "./ThreadRowMenu.types";

const roundedCorner = Shape.RoundedCorner;

// A thread has too many actions for an anchored dropdown, so Android lists them in a sheet.
export function ThreadRowMenu(props: ThreadRowMenuProps) {
  const [open, setOpen] = useState(false);
  // Recycling rebinds the row to another thread without remounting; an open sheet must not act on it.
  const [boundIdentity, setBoundIdentity] = useState(props.identity);
  if (boundIdentity !== props.identity) {
    setBoundIdentity(props.identity);
    setOpen(false);
  }
  const child = props.children;
  return (
    <>
      {isValidElement(child)
        ? cloneElement(child as ReactElement<{ onLongPress?: () => void }>, {
            onLongPress: () => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              setOpen(true);
            },
          })
        : child}
      {open ? <ThreadActionSheet {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ThreadActionSheet(props: ThreadRowMenuProps & { readonly onClose: () => void }) {
  const { appearance, themeVariables: colors } = useAppearancePreferences();
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Rows inset 4dp so their 12dp item padding lands icons on the 16dp edge the header uses.
  const rowWidth = windowWidth - 8;
  const sheet = useRef<ModalBottomSheetRef>(null);
  const [path, setPath] = useState<readonly MenuAction[]>([]);
  const chosen = useRef(false);
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a recycled row rebind unmounts the sheet mid-hide; its pending action belongs to the old thread
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const title = resolveScaledTextRole("headline", appearance.baseFontSize);
  const caption = resolveScaledTextRole("caption", appearance.baseFontSize);
  const footnote = resolveScaledTextRole("footnote", appearance.baseFontSize);
  const visible = props.actions.filter((action) => !(action.attributes?.hidden ?? false));
  const { quick, sections } = groupThreadListV2RowSheetActions(visible);
  const parent = path.at(-1) ?? null;

  const press = (action: MenuAction) => {
    // Taps during the exit animation are ignored.
    if (chosen.current) return;
    if ((action.subactions?.length ?? 0) > 0) {
      setPath((current) => [...current, action]);
      return;
    }
    // Dialogs and sheets an action opens must not stack on this one.
    chosen.current = true;
    void (sheet.current?.hide() ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        if (!mounted.current) return;
        props.onClose();
        if (action.id === undefined) return;
        props.onPressAction?.({
          nativeEvent: { event: action.id },
        } as Parameters<NonNullable<MenuComponentProps["onPressAction"]>>[0]);
      });
  };
  const back = () => {
    if (!chosen.current) setPath((current) => current.slice(0, -1));
  };
  const divider = <HorizontalDivider color={colors["--color-border"]} />;

  return (
    // Recycled thread rows can detach a zero-sized native host.
    <OverlayPortal>
      <NativeThemeHost style={{ height: 0, width: 0 }}>
        <ModalBottomSheet
          ref={sheet}
          skipPartiallyExpanded
          // Back leaves a submenu before it closes the sheet.
          interceptBackPress={parent !== null}
          onBackPress={back}
          onDismissRequest={props.onClose}
          containerColor={colors["--color-card-alt"]}
          contentColor={colors["--color-foreground"]}
          scrimColor={colors["--color-backdrop"]}
          // A full-height sheet would otherwise run under the status bar.
          modifiers={[padding(0, insets.top, 0, 0)]}
        >
          <Column modifiers={[fillMaxWidth(), verticalScroll(), padding(0, 0, 0, 16)]}>
            <Column modifiers={[fillMaxWidth(), padding(16, 0, 16, 16)]}>
              <Text maxLines={2} overflow="ellipsis" style={{ ...title, fontWeight: "600" }}>
                {props.sheetTitle}
              </Text>
              {props.sheetSubtitle ? (
                <Text
                  maxLines={1}
                  overflow="ellipsis"
                  color={colors["--color-foreground-secondary"]}
                  style={footnote}
                >
                  {props.sheetSubtitle}
                </Text>
              ) : null}
            </Column>
            {parent ? (
              <Column modifiers={[fillMaxWidth(), padding(4, 0, 4, 0)]}>
                <MenuPopupItems
                  menuWidth={rowWidth}
                  actions={(parent.subactions ?? []).filter(
                    (action) => !(action.attributes?.hidden ?? false),
                  )}
                  parent={parent}
                  onPress={press}
                  onBack={back}
                />
              </Column>
            ) : (
              <>
                {quick.length > 0 ? (
                  <Row
                    horizontalArrangement={{ spacedBy: 8 }}
                    modifiers={[fillMaxWidth(), padding(16, 0, 16, 12)]}
                  >
                    {quick.map((action) => (
                      <Surface
                        key={action.id}
                        onClick={() => press(action)}
                        color={colors["--color-grouped-card"]}
                        shape={roundedCorner({
                          cornerRadii: { topStart: 16, topEnd: 16, bottomStart: 16, bottomEnd: 16 },
                        })}
                        modifiers={[weight(1)]}
                      >
                        <Column
                          horizontalAlignment="center"
                          verticalArrangement={{ spacedBy: 6 }}
                          modifiers={[fillMaxWidth(), padding(4, 12, 4, 10)]}
                        >
                          {action.image && isAppSymbolName(action.image) ? (
                            <MenuIcon name={action.image} onPress={() => press(action)} />
                          ) : null}
                          <Text
                            maxLines={1}
                            overflow="ellipsis"
                            color={colors["--color-foreground"]}
                            style={caption}
                          >
                            {action.title}
                          </Text>
                        </Column>
                      </Surface>
                    ))}
                  </Row>
                ) : null}
                {sections.map((section, index) => (
                  <Column key={section[0]?.id ?? section[0]?.title} modifiers={[fillMaxWidth()]}>
                    {index > 0 || quick.length > 0 ? divider : null}
                    <Column modifiers={[fillMaxWidth(), padding(4, 0, 4, 0)]}>
                      <MenuPopupItems
                        menuWidth={rowWidth}
                        actions={section}
                        parent={null}
                        onPress={press}
                        onBack={back}
                      />
                    </Column>
                  </Column>
                ))}
              </>
            )}
          </Column>
        </ModalBottomSheet>
      </NativeThemeHost>
    </OverlayPortal>
  );
}
