import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import { toolActivityFaviconUrl } from "@t3tools/shared/favicon";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";
import { Image } from "nitro-ui-renderer";

import { useAssetUrl } from "../../state/assets.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { iconImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

const SIZE = 16;
const IMAGE_LAYOUT = { width: SIZE, height: SIZE, overflow: "hidden" } as const;
const IMAGE_STYLE = { cornerRadius: 3 } as const;
// apps/mobile dims a tool image in dark mode so it sits with the muted glyphs around it.
const IMAGE_STYLE_DARK = { cornerRadius: 3, opacity: 0.7 } as const;

const NO_SERVER_ICONS: ReadonlyMap<string, ToolActivityIcon> = new Map();
const noServerIconsAtom = Atom.make(NO_SERVER_ICONS);

/**
 * The environment's MCP server icons by lower-cased server name, fetched once for every thread
 * of the environment. Tool rows carry only their server's name, so no row stores an icon.
 */
const mcpServerIconsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    // Most environments have no servers, so they never ask.
    const servers = get(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? {};
    if (Object.keys(servers).length === 0) return NO_SERVER_ICONS;
    const icons = AsyncResult.getOrElse(
      get(serverEnvironment.mcpServerIcons({ environmentId, input: {} })),
      () => null,
    )?.icons;
    if (icons === undefined) return NO_SERVER_ICONS;
    return new Map<string, ToolActivityIcon>(
      Object.entries(icons).map(([name, logoUrl]) => [
        name.toLowerCase(),
        { _tag: "themed-logo", logoUrl },
      ]),
    );
  }),
);

/**
 * The icon T3 found for the MCP server a tool call came from, when T3 serves that server.
 * `sourceKey` is the call's `toolSource.key`, such as `mcp:axiom`; any other row asks nothing.
 */
export function useMcpServerIcon(
  environmentId: EnvironmentId,
  sourceKey: string | undefined,
): ToolActivityIcon | undefined {
  const name = sourceKey?.startsWith("mcp:") ? sourceKey.slice(4) : undefined;
  return useAtomValue(
    name === undefined ? noServerIconsAtom : mcpServerIconsAtom(environmentId),
    (icons) => (name === undefined ? undefined : icons.get(name)),
  );
}

type IconLoader = ReturnType<typeof iconImageLoaderFor>;

// Rows are recycled as the list scrolls, so an image that has loaded once draws at once. By loader,
// not URL: an evicted loader's successor may fail to load, and then the glyph has to stay.
const loadedImages = new WeakSet<IconLoader>();

function ToolActivityImage(props: {
  readonly url: string | null;
  readonly fallback: string;
  readonly color: string;
}) {
  const theme = useTheme();
  const { url } = props;
  const image = url === null ? null : iconImageLoaderFor(url, SIZE * 3);
  const [loaded, setLoaded] = useState<IconLoader | null>(null);
  // An Image never reports a failed load, so the glyph stays until the image has arrived.
  useEffect(() => {
    if (image === null || loadedImages.has(image)) return;
    let current = true;
    image.loadImage().then(
      () => {
        loadedImages.add(image);
        if (current) setLoaded(image);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [image]);
  return image !== null && (image === loaded || loadedImages.has(image)) ? (
    <Image
      image={image}
      resizeMode="contain"
      layout={IMAGE_LAYOUT}
      style={theme.appearance === "dark" ? IMAGE_STYLE_DARK : IMAGE_STYLE}
    />
  ) : (
    <Icon name={props.fallback} size={14} color={props.color} />
  );
}

function NativeAppToolActivityIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly app: Extract<ToolActivityIcon, { readonly _tag: "native-app" }>["app"];
  readonly fallback: string;
  readonly color: string;
}) {
  const url = useAssetUrl(props.environmentId, { _tag: "native-app-icon", app: props.app });
  return <ToolActivityImage url={url} fallback={props.fallback} color={props.color} />;
}

/**
 * apps/mobile's ToolActivityIconView: the image a tool call names (a site's favicon, an app's
 * icon, an MCP server's logo), with the row's glyph until it has loaded.
 */
export function ToolActivityIconView(props: {
  readonly environmentId: EnvironmentId;
  readonly icon: ToolActivityIcon;
  readonly fallback: string;
  readonly color: string;
}) {
  const theme = useTheme();
  const { icon } = props;
  if (icon._tag === "native-app") {
    return (
      <NativeAppToolActivityIcon
        environmentId={props.environmentId}
        app={icon.app}
        fallback={props.fallback}
        color={props.color}
      />
    );
  }
  const url =
    icon._tag === "website"
      ? toolActivityFaviconUrl(icon, theme.appearance, 32)
      : theme.appearance === "dark"
        ? (icon.logoUrlDark ?? icon.logoUrl)
        : icon.logoUrl;
  return <ToolActivityImage url={url} fallback={props.fallback} color={props.color} />;
}
