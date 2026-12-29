import { useAtomValue } from "@effect/atom-react";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  ENVIRONMENT_MACHINE_KINDS,
  type EnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import {
  AnimationCurve,
  Application,
  GestureRecognizerState,
  LongPressGestureRecognizer,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { type IconAnchor, iconPickerAtom } from "../../state/environmentEditing.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { reducesMotion } from "../../ui/uikit.ts";
import { saveEnvironmentIdentity } from "./environmentActions.ts";
import { useEnvironmentPage } from "./environmentPage.ts";

const COLUMNS = 4;
const PADDING = 14;
const CELL_HEIGHT = 72;
const ROW_GAP = 6;
const MAX_WIDTH = 320;
const PAGE_MARGIN = 12;
const ANCHOR_GAP = 8;
const ROWS = Array.from(
  { length: Math.ceil(ENVIRONMENT_MACHINE_KINDS.length / COLUMNS) },
  (_, row) => ENVIRONMENT_MACHINE_KINDS.slice(row * COLUMNS, (row + 1) * COLUMNS),
);
const HEIGHT = 2 * PADDING + ROWS.length * CELL_HEIGHT + (ROWS.length - 1) * ROW_GAP;

// The app's menus on Android (T3Menu) take as long.
const OPEN_SECONDS = 0.2;
const CLOSE_SECONDS = 0.12;
const OPENS_FROM = 0.88;
const CLOSES_TO = 0.95;

/**
 * Every kind at once, since an icon is chosen by looking, in a card floating over the page. The
 * system menus can't show a grid with names. One tap saves.
 */
export function EnvironmentIconPicker() {
  const { presentation, access } = useEnvironmentPage();
  const open = useAtomValue(iconPickerAtom(presentation.entry.target.environmentId));
  const anchor = access.canChangeIcon ? open : null;
  // Drawn until it has faded out.
  const [drawn, setDrawn] = useState<IconAnchor | null>(null);
  if (anchor !== null && anchor !== drawn) setDrawn(anchor);
  return drawn === null ? null : (
    <Popover anchor={drawn} closing={anchor === null} onClosed={() => setDrawn(null)} />
  );
}

/** Scales around the card's top center, where the icon is. */
function setCard(view: ViewRef, opacity: number, scale: number) {
  view.opacity = opacity;
  view.setScale(scale, scale, 1);
  view.setTranslation(0, (-HEIGHT * (1 - scale)) / 2, 0);
}

function Popover(props: {
  readonly anchor: IconAnchor;
  readonly closing: boolean;
  readonly onClosed: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentation } = useEnvironmentPage();
  const { serverConfig } = presentation;
  const { environmentId } = presentation.entry.target;
  const { anchor, closing, onClosed } = props;
  const card = useRef<ViewRef | null>(null);

  useLayoutEffect(() => {
    const view = card.current;
    if (view === null) return;
    const still = reducesMotion();
    if (!closing) {
      setCard(view, 0, still ? 1 : OPENS_FROM);
      view.animate(OPEN_SECONDS, AnimationCurve.EaseOut, () => setCard(view, 1, 1));
      return;
    }
    view.animate(CLOSE_SECONDS, AnimationCurve.EaseIn, () =>
      setCard(view, 0, still ? 1 : CLOSES_TO),
    );
    const timer = setTimeout(onClosed, CLOSE_SECONDS * 1000);
    return () => clearTimeout(timer);
  }, [closing, onClosed]);

  // Back closes the picker first. A page the system already took away can't be kept.
  useEffect(() => {
    if (closing) return;
    return navigation.addListener("beforeRemove", (event) => {
      const picker = iconPickerAtom(environmentId);
      if (event.data.action.type === "POP" || appAtomRegistry.get(picker) === null) return;
      event.preventDefault();
      appAtomRegistry.set(picker, null);
    });
  }, [closing, navigation, environmentId]);

  // Closes as a finger lands, so a drag that would scroll the page closes it too.
  const outside = useMemo(() => {
    const touch = new LongPressGestureRecognizer();
    // Not zero, which Android draws a pressed state for, here over the whole page.
    touch.minimumPressDuration = 0.001;
    touch.onLongPress = (recognizer) => {
      if (recognizer.state === GestureRecognizerState.Began) {
        appAtomRegistry.set(iconPickerAtom(environmentId), null);
      }
    };
    return [touch];
  }, [environmentId]);

  const pick = (kind: EnvironmentMachineKind) => {
    appAtomRegistry.set(iconPickerAtom(environmentId), null);
    const detected = serverConfig?.environment.platform.machine ?? "server";
    void saveEnvironmentIdentity(
      environmentId,
      { environmentIcon: kind === detected ? null : kind },
      mNow(msg("Could not change the icon")),
    );
  };

  const selected = resolveEnvironmentMachineKind(serverConfig);
  const width = Math.min(MAX_WIDTH, anchor.pageWidth - 2 * PAGE_MARGIN);
  const left = Math.min(
    Math.max(PAGE_MARGIN, anchor.centerX - width / 2),
    anchor.pageWidth - PAGE_MARGIN - width,
  );
  const cellWidth = (width - 2 * PADDING) / COLUMNS;
  return (
    <View
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      isUserInteractionEnabled={!closing}
    >
      <View
        gestureRecognizers={outside}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      />
      <View
        ref={card}
        layout={{
          position: "absolute",
          left,
          top: anchor.bottom + ANCHOR_GAP,
          width,
          height: HEIGHT,
          padding: PADDING,
          gap: ROW_GAP,
        }}
        style={{
          background: theme.cardAlt,
          cornerRadius: 24,
          boxShadow: Application.supportsShadows
            ? [{ offsetX: 0, offsetY: 8, blurRadius: 28, color: theme.composerShadow }]
            : undefined,
        }}
      >
        {ROWS.map((kinds) => (
          <View key={kinds[0]} layout={{ flexDirection: "row", height: CELL_HEIGHT }}>
            {kinds.map((kind) => {
              const current = kind === selected;
              const color = current ? theme.primaryText : theme.foreground;
              const label = m(ENVIRONMENT_MACHINE_KIND_LABELS[kind]);
              return (
                <Pressable
                  key={kind}
                  onPress={() => pick(kind)}
                  accessibilityTitle={current ? m(msg`${{ title: label }} (selected)`) : label}
                  layout={{
                    width: cellWidth,
                    height: CELL_HEIGHT,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  }}
                  style={{
                    cornerRadius: 14,
                    ...(current ? { background: theme.subtleStrong } : {}),
                  }}
                >
                  <Icon name={MACHINE_SYMBOLS[kind]} size={24} color={color} />
                  <Text fontSize={11} color={current ? color : theme.muted} numberOfLines={1}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}
