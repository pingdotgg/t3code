import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts";
import { Image, MaskedView, Text, useColorScheme, View } from "react-nitro-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { providerIcons } from "./icons/index.ts";

/**
 * The provider's mark from scripts/provider-icons.ts; drivers without one get a neutral glyph. An
 * ACP registry agent shows its official icon in the text color, as apps/mobile tints it.
 */
export function ProviderIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
}) {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const theme = useTheme();
  const acpIconUrl =
    props.driver === "acpRegistry" ? resolveOfficialAcpRegistryIconUrl(props.iconUrl) : null;
  if (acpIconUrl !== null) {
    return (
      <MaskedView
        layout={{ width: props.size, height: props.size }}
        maskElement={
          <Image
            image={imageLoaderFor(acpIconUrl)}
            resizeMode="contain"
            layout={{ width: props.size, height: props.size }}
          />
        }
      >
        <View
          layout={{ width: props.size, height: props.size }}
          style={{ background: theme.foreground }}
        />
      </MaskedView>
    );
  }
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

/**
 * apps/mobile's ProviderInstanceIcon: the provider's mark, with the instance's initials in its
 * accent color when several instances of a driver could be confused.
 */
export function ProviderInstanceIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
}) {
  const theme = useTheme();
  const accentColor = normalizeProviderAccentColor(props.accentColor);
  return (
    <View layout={{ width: props.size, height: props.size }}>
      <View style={{ opacity: 0.6 }}>
        <ProviderIcon driver={props.driver} size={props.size} iconUrl={props.iconUrl} />
      </View>
      {props.showBadge ? (
        <View
          layout={{
            position: "absolute",
            right: -3,
            bottom: -3,
            width: 32,
            alignItems: "flex-end",
          }}
        >
          <View
            layout={{
              height: 12,
              minWidth: 12,
              paddingLeft: 2,
              paddingRight: 2,
              borderWidth: 1,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{
              background: accentColor ?? theme.card,
              borderColor: theme.screen,
              cornerRadius: 6,
            }}
          >
            <Text
              fontSize={7}
              lineHeight={9}
              fontWeight="semibold"
              color={accentColor ? providerAccentForegroundColor(accentColor) : theme.muted}
              numberOfLines={1}
            >
              {providerInstanceInitials(props.displayName)}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
