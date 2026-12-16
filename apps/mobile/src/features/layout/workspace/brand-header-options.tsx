import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { msg, mSource } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";

import { brandTitleOffset, CompactBrandTitle } from "../../../components/CompactBrandTitle";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import type { MessageResolver } from "../../../i18n/messages";

function renderCompactBrandTitle() {
  return <CompactBrandTitle allowFontScaling={Platform.OS === "ios"} />;
}

export function getCompactBrandHeaderOptions(
  fallbackTitleStyle?: NativeStackNavigationOptions["headerTitleStyle"],
  resolve: MessageResolver = mSource,
): NativeStackNavigationOptions {
  return {
    headerTitle: renderCompactBrandTitle,
    headerTitleStyle: fallbackTitleStyle,
    title: resolve(msg({ context: "screen title, list of chat threads" })`Threads`),
    unstable_headerLeftItems: undefined,
  };
}

export function getConnectionAwareBrandHeaderOptions(opts: {
  readonly headerWidth: number;
  readonly trailingItemCount?: number;
  readonly onOpenEnvironments: () => void;
  readonly fallbackTitleStyle?: NativeStackNavigationOptions["headerTitleStyle"];
  readonly resolve?: MessageResolver;
  /** Replaces the brand in the title, still capped to the width the header's items leave. */
  readonly brand?: ReactNode;
}): NativeStackNavigationOptions {
  const maxWidth = Math.max(0, opts.headerWidth - 64 - 44 * (opts.trailingItemCount ?? 1));
  const brand =
    opts.brand === undefined ? (
      <CompactBrandTitle />
    ) : (
      <View style={{ maxWidth, minWidth: 0, flexShrink: 1, flexDirection: "row" }}>
        {opts.brand}
      </View>
    );

  return {
    ...getCompactBrandHeaderOptions(opts.fallbackTitleStyle, opts.resolve),
    headerTitle: () => (
      <WorkspaceConnectionTitle
        keepBrand={opts.brand !== undefined}
        brand={brand}
        maxWidth={maxWidth}
        onPress={opts.onOpenEnvironments}
        statusOffset={brandTitleOffset()}
      />
    ),
  };
}
