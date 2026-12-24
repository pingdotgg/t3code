import { useAtomValue } from "@effect/atom-react";
import { hasSettingTitle, settingsJumpAtom } from "@t3tools/client-runtime/mobile-settings-search";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useRef,
} from "react";
import { View, type ViewInstance } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListSection } from "../../../components/ui/ListSection";
import { ScreenScrollContext } from "../../../components/ui/ScreenScrollView";

/**
 * Set while the Settings list is a split view's sidebar, naming the page open beside it. Like the
 * system Settings app, the sidebar lists plain rows and highlights that page instead of cards.
 */
export const SettingsSidebarContext = createContext<{ readonly selected: string | null } | null>(
  null,
);

/** Scrolls its page here when the settings search opened the page for something inside. */
export function SettingsJumpTarget(props: {
  readonly title?: string | undefined;
  readonly children: ReactNode;
}) {
  const jump = useAtomValue(settingsJumpAtom);
  const scrollTo = use(ScreenScrollContext);
  const view = useRef<ViewInstance | null>(null);
  const targeted =
    jump !== null &&
    scrollTo !== null &&
    (props.title === jump.title || hasSettingTitle(props.children, jump.title));
  const go = useEffectEvent(() => {
    if (view.current !== null) scrollTo?.(view.current);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native view once the target is laid out
  useEffect(() => {
    if (targeted && jump !== null) go();
  }, [targeted, jump]);
  return (
    <View
      ref={view}
      collapsable={false}
      // What loads above it can still push it down.
      onLayout={() => {
        if (targeted && view.current !== null) scrollTo(view.current);
      }}
    >
      {props.children}
    </View>
  );
}

export function SettingsSection(props: ComponentProps<typeof ListSection>) {
  if (!use(SettingsSidebarContext)) {
    return (
      <SettingsJumpTarget title={props.title}>
        <ListSection {...props} />
      </SettingsJumpTarget>
    );
  }
  return (
    <View className="gap-1">
      {props.title ? (
        <View className="flex-row items-center justify-between gap-3 px-2">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            {props.titleIcon}
            <Text textRole="footnote" className="shrink font-t3-medium text-foreground-muted">
              {props.title}
            </Text>
          </View>
          {props.trailing}
        </View>
      ) : null}
      <View>{props.children}</View>
      {props.footer ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {props.footer}
        </Text>
      ) : null}
    </View>
  );
}
