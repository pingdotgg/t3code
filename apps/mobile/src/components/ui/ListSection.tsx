import { createContext, type ReactNode } from "react";
import { Platform, View } from "react-native";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { AppText as Text } from "./AppText";
import { SurfaceFrame } from "./SurfaceFrame";

/** True when a grouped section already paints its own card surface underneath its rows. */
export const ListSectionSurfaceContext = createContext(false);

export function ListSection(props: {
  readonly title?: string;
  readonly titleIcon?: ReactNode;
  readonly trailing?: ReactNode;
  readonly children: ReactNode;
  readonly footer?: string;
}) {
  const { surfaceTokens } = useAppearancePreferences();
  const borderRadius =
    Platform.OS === "android" ? MOBILE_SHAPE.group.android : MOBILE_SHAPE.group.ios;
  return (
    <View className="gap-2">
      {props.title ? (
        <View className="flex-row items-center justify-between gap-3">
          <View
            className={
              Platform.OS === "android"
                ? "min-w-0 flex-1 flex-row items-center gap-2 px-4"
                : "min-w-0 flex-1 flex-row items-center gap-2 px-2"
            }
          >
            {props.titleIcon}
            <Text textRole="footnote" className="shrink font-t3-medium text-foreground-muted">
              {props.title}
            </Text>
          </View>
          {props.trailing}
        </View>
      ) : null}
      {surfaceTokens ? (
        <SurfaceFrame tokens={surfaceTokens.card} borderRadius={borderRadius}>
          <ListSectionSurfaceContext value={true}>{props.children}</ListSectionSurfaceContext>
        </SurfaceFrame>
      ) : (
        <View
          className="overflow-hidden border-continuous bg-grouped-card"
          style={{ borderRadius }}
        >
          {props.children}
        </View>
      )}
      {props.footer ? (
        <Text textRole="footnote" className="px-4 text-foreground-muted">
          {props.footer}
        </Text>
      ) : null}
    </View>
  );
}
