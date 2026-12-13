/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PRODUCTS } from "@t3tools/client-runtime/moorage-sample-work";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Menu } from "../components/ui/Menu";
import { useAndroidControlSizing } from "../components/ui/useAndroidControlSizing";
import { ALL_SCOPE, findProject, useWorkScope } from "./work";

/** The Work tab's title is the Project it shows, and switches it, as the web's breadcrumb does. */
export function WorkTitle() {
  const [scope, setScope] = useWorkScope();
  const { scale } = useAndroidControlSizing();
  const project = scope.slug === ALL_SCOPE ? null : findProject(scope.slug);
  return (
    <Menu
      title="Project"
      actions={[
        {
          id: ALL_SCOPE,
          title: "All",
          subtitle: "Every Product",
          state: project === null ? ("on" as const) : ("off" as const),
        },
        ...PRODUCTS.flatMap((product) =>
          product.projects.map((entry) => ({
            id: entry.slug,
            title: entry.name,
            subtitle: product.name,
            state: entry.slug === project?.slug ? ("on" as const) : ("off" as const),
          })),
        ),
      ]}
      onPressAction={({ nativeEvent }) => setScope({ ...scope, slug: nativeEvent.event })}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          project ? `${project.product}, ${project.name}, switch Project` : "All, switch Project"
        }
        hitSlop={8}
        className="flex-row items-center gap-2"
      >
        <View className="h-7 w-7 items-center justify-center rounded-lg bg-primary">
          <Text className="text-2xs font-t3-bold text-primary-foreground">
            {project?.monogram ?? "∗"}
          </Text>
        </View>
        <Text
          allowFontScaling={Platform.OS === "ios"}
          maxFontSizeMultiplier={1.4}
          numberOfLines={1}
          className="shrink font-t3-bold text-foreground"
          style={{ fontSize: 20 * scale, letterSpacing: -0.4 * scale }}
        >
          {project?.name ?? "All"}
        </Text>
        <SymbolView
          name="chevron.down"
          size={Math.round(12 * scale)}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
          weight="semibold"
        />
      </Pressable>
    </Menu>
  );
}
