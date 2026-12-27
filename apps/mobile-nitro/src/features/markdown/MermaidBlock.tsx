// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import {
  loadDiagram,
  mermaidSvgForNative,
  withDiagramBackground,
} from "@t3tools/client-runtime/native-mermaid";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { Suspense, use, useState, type ReactNode } from "react";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { openImagePreview } from "../files/openImagePreview.ts";

type Props = { environmentId: EnvironmentId; source: string; fallback: ReactNode };
export function MermaidBlock(props: Props) {
  return (
    <Suspense fallback={props.fallback}>
      <Diagram {...props} />
    </Suspense>
  );
}
function Diagram({ environmentId, source, fallback }: Props) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [showCode, setShowCode] = useState(false);
  const diagram = use(loadDiagram(source.trim()));
  if (diagram.status !== "ready") return fallback;
  const xml = withDiagramBackground(
    mermaidSvgForNative(diagram.svg, {
      "--pele-bg": theme.codeBackground,
      "--pele-fg": theme.foreground,
      "--pele-line": theme.muted,
      "--pele-muted": theme.muted,
      "--pele-surface": theme.screen,
      "--pele-border": theme.muted,
      "--pele-accent": theme.primaryText,
    }),
    theme.codeBackground,
  );
  const url = "data:image/svg+xml," + encodeURIComponent(xml);
  return (
    <View layout={{ gap: 6 }}>
      <Pressable
        onPress={() => setShowCode(!showCode)}
        layout={{ alignSelf: "flex-end", padding: 8 }}
      >
        <Text fontSize={13} color={theme.primaryText}>
          {showCode ? m(msg("Show diagram")) : m(msg("Show code"))}
        </Text>
      </Pressable>
      {showCode ? (
        fallback
      ) : (
        <Pressable
          accessibilityTitle={m(msg("Expand diagram"))}
          onPress={() =>
            openImagePreview(navigation, { environmentId, title: m(msg("Mermaid diagram")), url })
          }
        >
          <Image
            image={svgImageLoaderFor(url)}
            resizeMode="contain"
            layout={{
              height: Math.min(360, Math.max(88, (320 * diagram.height) / diagram.width)),
              alignSelf: "stretch",
            }}
            style={{ background: theme.codeBackground, cornerRadius: 10 }}
          />
        </Pressable>
      )}
    </View>
  );
}
