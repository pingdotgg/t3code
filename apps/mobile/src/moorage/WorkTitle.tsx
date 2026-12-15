/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  ALL_SCOPE,
  findWorkScope,
  productScope,
} from "@t3tools/client-runtime/moorage-sample-work";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Menu } from "../components/ui/Menu";
import { useAndroidControlSizing } from "../components/ui/useAndroidControlSizing";
import { useProducts } from "./products";
import { useWorkScope } from "./work";

/** The Work tab's title is the Product or Project it shows, and switches it, as the web's breadcrumb does. */
export function WorkTitle() {
  const [scope, setScope] = useWorkScope();
  const { scale } = useAndroidControlSizing();
  const { products } = useProducts();
  const shown = findWorkScope(products, scope.slug);
  const name = shown?.project?.name ?? shown?.product?.name ?? "All";
  const state = (slug: string) => (slug === scope.slug ? ("on" as const) : ("off" as const));
  return (
    <Menu
      title="Product or Project"
      actions={[
        {
          id: ALL_SCOPE,
          title: "All",
          subtitle: "Every Product",
          state: state(ALL_SCOPE),
        },
        ...products.flatMap((product) => [
          {
            id: productScope(product),
            title: product.name,
            subtitle: "All its Projects",
            state: state(productScope(product)),
          },
          ...product.projects.map((entry) => ({
            id: entry.slug,
            title: entry.name,
            subtitle: `Project in ${product.name}`,
            state: state(entry.slug),
          })),
        ]),
      ]}
      onPressAction={({ nativeEvent }) => setScope({ ...scope, slug: nativeEvent.event })}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          shown?.project
            ? `${shown.project.product}, ${name}, switch Project`
            : `${name}, switch Project`
        }
        hitSlop={8}
        className="flex-row items-center gap-2"
      >
        <View className="h-7 w-7 items-center justify-center rounded-lg bg-primary">
          <Text className="text-2xs font-t3-bold text-primary-foreground">
            {shown?.project?.monogram ?? shown?.product?.name.slice(0, 2).toUpperCase() ?? "∗"}
          </Text>
        </View>
        <Text
          allowFontScaling={Platform.OS === "ios"}
          maxFontSizeMultiplier={1.4}
          numberOfLines={1}
          className="shrink font-t3-bold text-foreground"
          style={{ fontSize: 20 * scale, letterSpacing: -0.4 * scale }}
        >
          {name}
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
