import { Image, useColorScheme } from "react-nitro-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { providerIcons } from "./icons/index.ts";

/** The provider's mark from scripts/provider-icons.ts; drivers without one get a neutral glyph. */
export function ProviderIcon(props: { readonly driver: string; readonly size: number }) {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const theme = useTheme();
  const icon = providerIcons[props.driver];
  if (icon === undefined) return <Icon name="cpu" size={props.size} color={theme.secondary} />;
  return (
    <Image
      image={icon[scheme]}
      resizeMode="contain"
      layout={{ width: props.size, height: props.size }}
    />
  );
}
